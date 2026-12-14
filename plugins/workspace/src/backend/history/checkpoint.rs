//! Only xterm knows the rendered grid. Keep one bounded serialization plus
//! references into the existing byte journal, never another copy of live output.
use super::{History, State};
use serde_json::{json, Value};

const MAX_SCREEN: usize = 256 << 10;
const MAX_RESIZES: usize = 64;

struct Screen {
    position: usize,
    cols: u32,
    rows: u32,
    data: String,
}

struct Resize {
    position: usize,
    cols: u32,
    rows: u32,
}

#[derive(Default)]
pub(super) struct Checkpoint {
    screen: Option<Screen>,
    changes: Vec<Resize>,
    minimum: usize,
    incomplete: bool,
}

impl History {
    // Invalidates in-flight work before a new attachment begins rendering.
    fn attach(&mut self) {
        self.checkpoint.minimum = self.end;
    }

    pub fn restart(&mut self) {
        self.checkpoint = Checkpoint {
            minimum: self.end,
            ..Checkpoint::default()
        };
    }

    pub fn resized(&mut self, old: (u32, u32), cols: u32, rows: u32) {
        let cache = &mut self.checkpoint;
        cache.minimum = self.end;
        if self.end == 0 {
            return;
        }
        // Even before the first browser upload we can replay an intact
        // journal from its original blank screen at the original size.
        if cache.screen.is_none() && self.replay_start == 0 && !cache.incomplete {
            cache.screen = Some(Screen {
                position: 0,
                cols: old.0,
                rows: old.1,
                data: String::new(),
            });
        }
        if cache.screen.is_none() {
            return;
        }
        if cache.changes.len() == MAX_RESIZES {
            cache.screen = None;
            cache.changes.clear();
            cache.incomplete = true;
            return;
        }
        cache.changes.push(Resize {
            position: self.end,
            cols,
            rows,
        });
    }

    pub fn checkpoint(&mut self, position: usize, cols: u32, rows: u32, data: String) -> bool {
        if position == 0
            || position < self.replay_start.max(self.checkpoint.minimum)
            || position > self.end
            || (position < self.end && self.block(position)[0] & 0xc0 == 0x80)
            || self
                .checkpoint
                .screen
                .as_ref()
                .is_some_and(|s| position <= s.position)
            || data.len() > MAX_SCREEN
            || !valid_screen(&data)
        {
            return false;
        }
        let mut boundary = self.boundary.clone();
        let mut cursor = self.replay_start;
        while cursor < position {
            let block = self.block(cursor);
            let len = block.len().min(position - cursor);
            boundary.consume(&block[..len]);
            cursor += len;
        }
        if boundary.state != State::Ground
            || boundary
                .margins
                .iter()
                .any(|&(top, bottom)| top > 1 || (bottom != 0 && bottom != rows))
        {
            return false;
        }
        self.checkpoint.screen = Some(Screen {
            position,
            cols,
            rows,
            data,
        });
        self.checkpoint.changes.clear();
        self.checkpoint.incomplete = false;
        true
    }

    pub(super) fn expire_checkpoint(&mut self) {
        let cache = &mut self.checkpoint;
        if cache
            .screen
            .as_ref()
            .is_some_and(|s| s.position < self.replay_start)
        {
            cache.changes.clear();
            cache.screen = None;
            cache.incomplete = true;
        }
    }

    pub fn restore(&mut self, cols: u32, rows: u32) -> Value {
        self.attach();
        let cache = &self.checkpoint;
        let screen = cache
            .screen
            .as_ref()
            .filter(|s| s.position >= self.replay_start);
        let mut tail = Vec::new();
        // A retained screen is only usable when every subsequent byte and
        // resize is available. Otherwise start at the parser-safe raw window.
        let (data, cols, rows, incomplete) = if let Some(screen) = screen {
            let (mut pos, mut width, mut height) = (screen.position, screen.cols, screen.rows);
            for resize in &cache.changes {
                tail.push(self.segment(pos, resize.position, width, height));
                (pos, width, height) = (resize.position, resize.cols, resize.rows);
            }
            if pos != self.end || !cache.changes.is_empty() {
                tail.push(self.segment(pos, self.end, width, height));
            }
            (screen.data.clone(), screen.cols, screen.rows, false)
        } else {
            let incomplete = self.replay_start > 0 || cache.incomplete;
            (self.replay(), cols, rows, incomplete)
        };
        json!({"data":data,"cols":cols,"rows":rows,"offset":self.end,"tail":tail,"incomplete":incomplete})
    }

    fn segment(&self, start: usize, end: usize, cols: u32, rows: u32) -> Value {
        let data =
            String::from_utf8(self.read(start, end)).expect("terminal frame boundaries are UTF-8");
        json!({"cols":cols,"rows":rows,"data":data})
    }
}

// SerializeAddon emits printable cells, CR/LF, cursor movement, SGR and
// terminal modes. In particular, never store OSC, DCS or device queries.
fn valid_screen(data: &str) -> bool {
    let mut chars = data.chars();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.next() != Some('[') {
                return false;
            }
            let Some(final_byte) = chars.find(|c| !matches!(c, '0'..='9' | ';' | ':' | '?')) else {
                return false;
            };
            if !matches!(
                final_byte,
                'A' | 'B' | 'C' | 'D' | 'H' | 'K' | 'X' | 'm' | 'h' | 'l'
            ) {
                return false;
            }
        } else if ch.is_control() && !matches!(ch, '\r' | '\n' | '\t' | '\x08') {
            return false;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_complete_monotonic_screen_boundaries() {
        let mut history = History::default();
        history.append("中\x1b[3;", false);
        for offset in [0, 1, 2, 4, 5, 6, 7, 8] {
            assert!(
                !history.checkpoint(offset, 80, 24, "invalid".into()),
                "{offset}"
            );
        }
        assert!(history.checkpoint(3, 80, 24, "中".into()));
        assert!(!history.checkpoint(3, 80, 24, "again".into()));
        history.append("2H界\x1b]0;title", false);
        assert!(!history.checkpoint(history.end, 80, 24, "invalid".into()));
        history.append("\u{7}\x1bP1;2qwaiting", false);
        assert!(!history.checkpoint(history.end, 80, 24, "invalid".into()));
        history.append("\x1b\\", false);
        for invalid in ["\x1b[", "\x1b]52;c;data\x07", "\x1b[6n", "\x1bPdata\x1b\\"] {
            assert!(!history.checkpoint(history.end, 80, 24, invalid.into()));
        }
        assert!(!history.checkpoint(history.end, 80, 24, "a".repeat(MAX_SCREEN + 1)));
        assert!(history.checkpoint(history.end, 80, 24, "中\x1b[3;2H界\x1b[?2004h".into()));
    }

    #[test]
    fn stale_screen_never_splices_across_overwritten_bytes_or_resize_events() {
        for marked in [true, false] {
            let mut history = History::default();
            history.append("initial", marked);
            let position = history.end;
            assert!(history.checkpoint(position, 80, 24, "older".into()));
            history.append(&"x".repeat(super::super::REPLAY), marked);
            assert_eq!(history.restore(80, 24)["data"], "older");
            history.append("中", marked);
            let fallback = history.restore(80, 24);
            assert_eq!(fallback["incomplete"], true);
            assert_eq!(fallback["tail"], json!([]));
            assert!(fallback["data"].as_str().unwrap().ends_with("中"));
            assert!(!history.checkpoint(position, 80, 24, "older".into()));
            assert!(history.checkpoint(history.end, 80, 24, "new".into()));
            for _ in 0..=MAX_RESIZES {
                history.resized((80, 24), 81, 24);
            }
            let fallback = history.restore(81, 24);
            assert_ne!(fallback["data"], "new");
            assert_eq!(fallback["incomplete"], true);
            assert!(history.checkpoint(history.end, 81, 24, "latest".into()));
            history.restart();
            assert_ne!(history.restore(81, 24)["data"], "latest");
        }
    }

    #[test]
    fn private_scroll_regions_must_keep_their_raw_sequence() {
        let mut history = History::default();
        history.append("prompt", false);
        assert!(history.checkpoint(history.end, 80, 24, "prompt".into()));
        history.append("\x1b[5;20r\x1b[?6h\x1b[6;2H测试", false);
        assert!(!history.checkpoint(history.end, 80, 24, "missing margins".into()));
        assert_eq!(
            history.restore(80, 24)["tail"][0]["data"],
            "\x1b[5;20r\x1b[?6h\x1b[6;2H测试"
        );
        history.append("\x1b[1;24r", false);
        assert!(history.checkpoint(history.end, 80, 24, "\x1b[?6h\x1b[1;1H".into()));
        history.append("\x1b[?1049h\x1b[2;8r", false);
        assert!(!history.checkpoint(history.end, 80, 24, "missing margins".into()));
        history.append("\x1b[?1049l", false);
        assert!(history.checkpoint(history.end, 80, 24, "normal".into()));
    }

    #[test]
    fn window_changes_before_first_capture_keep_the_original_grid() {
        let mut history = History::default();
        history.append("first", false);
        history.resized((80, 24), 60, 12);
        history.append("second", false);
        history.resized((60, 12), 96, 35);
        let result = history.restore(96, 35);
        assert_eq!(result["cols"], 80);
        assert_eq!(
            result["tail"],
            json!([
                {"data":"first","cols":80,"rows":24},
                {"data":"second","cols":60,"rows":12},
                {"data":"","cols":96,"rows":35}
            ])
        );
    }
}
