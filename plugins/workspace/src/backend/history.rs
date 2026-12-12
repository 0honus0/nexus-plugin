//! Absolute byte cursors keep pagination stable while output rolls in.
//! The replay parser advances with the 128 KiB window, independent of how
//! much history is retained. Reattachment never scans a full journal.
use crate::{
    streams::{self, Blocks},
    Reply,
};
use anstyle_parse::state::{state_change, Action, State};
use nexus_plugin::Host;
use serde_json::{json, Value};
use std::sync::Arc;

const CHUNK: usize = 64 << 10;
const REPLAY: usize = 128 << 10;
const LIMIT: usize = 100 << 20;
const PAGE: usize = 256 << 10;

const MODES: [u16; 19] = [
    47, 1047, 1049, 1, 6, 7, 12, 25, 45, 66, 1000, 1002, 1003, 1004, 1005, 1006, 1007, 1015, 2004,
];

#[derive(Clone, Default)]
struct Boundary {
    state: State,
    sequence: Vec<u8>,
    modes: [u8; MODES.len()],
}

fn advance(state: &mut State, byte: u8) -> Action {
    // Input is UTF-8. A continuation byte must not be treated as C1.
    if byte >= 128 {
        return Action::Print;
    }
    let (next, action) = state_change(*state, byte);
    if next != State::Anywhere {
        *state = next;
    }
    action
}

impl Boundary {
    fn step(&mut self, byte: u8) {
        if byte == 0x1b {
            self.sequence.clear();
        }
        if self.sequence.len() < 64 {
            self.sequence.push(byte);
        }
        let action = advance(&mut self.state, byte);
        if self.state != State::Ground {
            return;
        }
        if action == Action::EscDispatch && self.sequence == b"\x1bc" {
            self.modes.fill(0);
        } else if action == Action::CsiDispatch
            && matches!(byte, b'h' | b'l')
            && self.sequence.len() < 64
            && self.sequence.starts_with(b"\x1b[?")
        {
            if let Ok(params) = std::str::from_utf8(&self.sequence[3..self.sequence.len() - 1]) {
                for value in params.split(';').filter_map(|p| p.parse::<u16>().ok()) {
                    if let Some(i) = MODES.iter().position(|m| *m == value) {
                        self.modes[i] = byte;
                    }
                }
            }
        }
        self.sequence.clear();
    }

    fn consume(&mut self, mut bytes: &[u8]) {
        while !bytes.is_empty() {
            if self.state == State::Ground {
                let Some(start) = bytes.iter().position(|b| *b == 0x1b) else {
                    break;
                };
                bytes = &bytes[start..];
            }
            self.step(bytes[0]);
            bytes = &bytes[1..];
        }
    }

    fn prefix(&self) -> String {
        let mut prefix = String::new();
        for (mode, byte) in MODES.into_iter().zip(self.modes) {
            if byte != 0 {
                prefix.push_str(&format!("\x1b[?{mode}{}", byte as char));
            }
        }
        prefix
    }
}

pub fn plain(text: &str) -> String {
    let mut state = State::Ground;
    text.chars()
        .filter(|&ch| {
            if ch.is_ascii() {
                let action = advance(&mut state, ch as u8);
                return state == State::Ground
                    && (action == Action::Print || matches!(ch, '\n' | '\t'));
            }
            state == State::Ground && !ch.is_control()
        })
        .collect()
}

#[derive(Default)]
pub struct History {
    chunks: Blocks,
    start: usize,
    end: usize,
    replay_start: usize,
    boundary: Boundary,
}

impl History {
    pub fn len(&self) -> usize {
        self.end - self.start
    }

    fn block(&self, pos: usize) -> &[u8] {
        &self.chunks[pos / CHUNK - self.start / CHUNK][pos % CHUNK..]
    }

    fn read(&self, mut pos: usize, end: usize) -> Vec<u8> {
        let mut result = Vec::with_capacity(end - pos);
        while pos < end {
            let block = self.block(pos);
            let count = block.len().min(end - pos);
            result.extend_from_slice(&block[..count]);
            pos += count;
        }
        result
    }

    fn cut(&self, limit: usize) -> usize {
        let mut pos = self.end.saturating_sub(limit).max(self.start);
        while pos < self.end && self.block(pos)[0] & 0xc0 == 0x80 {
            pos += 1;
        }
        pos
    }

    fn trim(&mut self, pos: usize) {
        self.chunks.drain(..pos / CHUNK - self.start / CHUNK);
        self.start = pos;
    }

    pub fn unmark(&mut self) {
        self.trim(self.replay_start);
    }

    pub fn append(&mut self, text: &str, marked: bool) {
        let mut data = text.as_bytes();
        while !data.is_empty() {
            let pos = self.end % CHUNK;
            if pos == 0 {
                self.chunks.push_back(Arc::new(Vec::new()));
            }
            let count = (CHUNK - pos).min(data.len());
            Arc::make_mut(self.chunks.back_mut().unwrap()).extend_from_slice(&data[..count]);
            self.end += count;
            data = &data[count..];
        }
        let cut = self.cut(REPLAY);
        while self.replay_start < cut {
            let pos = self.replay_start;
            let block = &self.chunks[pos / CHUNK - self.start / CHUNK][pos % CHUNK..];
            let count = block.len().min(cut - pos);
            self.boundary.consume(&block[..count]);
            self.replay_start += count;
        }
        self.trim(if marked { self.cut(LIMIT) } else { cut });
    }

    pub fn replay(&self) -> String {
        let mut boundary = self.boundary.clone();
        let data = self.read(self.replay_start, self.end);
        let mut tail = data.as_slice();
        while boundary.state != State::Ground && !tail.is_empty() {
            boundary.step(tail[0]);
            tail = &tail[1..];
        }
        let mut result = boundary.prefix();
        result.push_str(&String::from_utf8_lossy(tail));
        result
    }

    pub fn page(&self, before: Option<usize>) -> Value {
        let mut end = before.unwrap_or(self.end).clamp(self.start, self.end);
        while end > self.start && end < self.end && self.block(end)[0] & 0xc0 == 0x80 {
            end -= 1;
        }
        let mut start = end.saturating_sub(PAGE).max(self.start);
        while start < end && self.block(start)[0] & 0xc0 == 0x80 {
            start += 1;
        }
        let data = self.read(start, end);
        let mut text = &data[..];
        if start > self.start {
            if let Some(index) = text.iter().take(2048).position(|b| *b == b'\n') {
                if index + 1 < text.len() {
                    start += index + 1;
                    text = &text[index + 1..];
                }
            }
        }
        json!({"data":plain(&String::from_utf8_lossy(text)), "before":(start>self.start).then_some(start), "truncated":self.start>0})
    }

    pub fn export(&self, host: &dyn Host, headers: Value) -> Reply {
        streams::start(host, 200, headers, self.chunks.clone(), self.start % CHUNK)
    }
}
