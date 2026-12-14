use super::{label, signature, Decoder, Error};
use chardetng::EncodingDetector;

pub const SAMPLE: usize = 64 * 1024;

impl Decoder {
    /// Replay the raw bytes from offset zero through the returned decoder.
    /// Only EOF makes an incomplete character at the sample boundary invalid.
    pub fn new(
        sample: &[u8],
        choice: &str,
        hint: Option<&str>,
        complete: bool,
    ) -> Result<Self, Error> {
        let complete = complete && sample.len() <= SAMPLE;
        let bytes = &sample[..sample.len().min(SAMPLE)];
        let mark = ["utf-8", "utf-16le", "utf-16be"]
            .into_iter()
            .find(|name| bytes.starts_with(signature(name)));
        let fallback = match hint {
            None | Some("gb18030") => "gb18030",
            Some("gbk") => "gbk",
            _ => return Err(Error::InvalidEncoding),
        };
        let name = if choice != "auto" {
            label(choice)?
        } else if let Some(mark) = mark {
            mark
        } else if bytes.contains(&0) {
            utf16_without_bom(bytes, complete).ok_or(Error::Binary)?
        } else {
            match std::str::from_utf8(bytes) {
                Ok(_) => "utf-8",
                Err(e) if !complete && e.error_len().is_none() => "utf-8",
                Err(_) => legacy(bytes, complete, fallback)?,
            }
        };
        Decoder::selected(name, mark == Some(name))
    }
}

fn utf16_without_bom(bytes: &[u8], complete: bool) -> Option<&'static str> {
    if bytes.len() < 4 || (complete && !bytes.len().is_multiple_of(2)) {
        return None;
    }
    let prefix = &bytes[..bytes.len().min(1024)];
    let mut zeroes = [0, 0];
    for (i, &byte) in prefix.iter().enumerate() {
        zeroes[i % 2] += usize::from(byte == 0);
    }
    let minimum = 2.max(prefix.len().div_ceil(8));
    match zeroes {
        [0, n] if n >= minimum => Some("utf-16le"),
        [n, 0] if n >= minimum => Some("utf-16be"),
        _ => None,
    }
}

fn legacy(bytes: &[u8], complete: bool, fallback: &'static str) -> Result<&'static str, Error> {
    let mut detector = EncodingDetector::new();
    detector.feed(bytes, complete);
    let (guess, certain) = detector.guess_assess(None, false);
    let guessed = match guess.name() {
        "GBK" | "gb18030" => fallback,
        "ISO-8859-8-I" => "iso-8859-8",
        name => label(&name.to_ascii_lowercase()).unwrap_or(fallback),
    };
    // The detector can report a codec which rejects part of its own sample.
    // Validate both candidates strictly before exposing the selection.
    let (first, second) = if certain {
        (guessed, fallback)
    } else {
        (fallback, guessed)
    };
    let mut scratch = Vec::new();
    if Decoder::selected(first, false)?
        .push(bytes, complete, &mut scratch)
        .is_ok()
    {
        return Ok(first);
    }
    if second != first {
        scratch.clear();
        Decoder::selected(second, false)?.push(bytes, complete, &mut scratch)?;
        return Ok(second);
    }
    Err(Error::InvalidText)
}
