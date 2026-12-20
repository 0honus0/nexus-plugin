use super::{relative, Result, FAILED, UNSAFE};
use std::collections::HashMap;

// Each tool prints fixed metadata fields followed by one separator. Keep
// leading and trailing spaces in the actual member name.
fn fields<const N: usize>(mut line: &str) -> Result<([&str; N], &str)> {
    let mut out = [""; N];
    for field in &mut out {
        (*field, line) = line.trim_start_matches(' ').split_once(' ').ok_or(UNSAFE)?;
    }
    Ok((out, line))
}

fn permissions(mode: &str, zip: bool) -> Result<bool> {
    let (kind, bits) = mode.as_bytes().split_first().ok_or(UNSAFE)?;
    if *kind != b'-' && *kind != b'd' && !(zip && *kind == b'?') {
        return Err(UNSAFE);
    }
    let pattern = match bits.len() {
        9 => "rwxrwxrwx",
        6 if zip => "rwxahs",
        _ => return Err(UNSAFE),
    };
    if bits
        .iter()
        .zip(pattern.bytes())
        .any(|(&bit, expected)| bit != b'-' && bit != expected)
    {
        return Err(UNSAFE);
    }
    Ok(*kind == b'd')
}

// GNU tar --quoting-style=c escapes non-ASCII bytes as octal in a C locale.
// Reject control characters and escaped slashes, regardless of the locale.
fn tar_name(text: &str) -> Result<String> {
    let mut input = text
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .ok_or(UNSAFE)?
        .bytes();
    let mut out = Vec::new();
    while let Some(b) = input.next() {
        if b == b'"' {
            return Err(UNSAFE);
        }
        if b != b'\\' {
            out.push(b);
            continue;
        }
        match input.next() {
            Some(ch @ (b'"' | b'?')) => out.push(ch),
            Some(first @ b'0'..=b'3') => {
                let (Some(b @ b'0'..=b'7'), Some(c @ b'0'..=b'7')) = (input.next(), input.next())
                else {
                    return Err(UNSAFE);
                };
                let value = ((first - b'0') << 6) | ((b - b'0') << 3) | (c - b'0');
                if value == b'/' {
                    return Err(UNSAFE);
                }
                out.push(value)
            }
            _ => return Err(UNSAFE),
        }
    }
    String::from_utf8(out).map_err(|_| UNSAFE)
}

#[derive(Default)]
pub(super) struct Listing {
    names: HashMap<String, bool>,
    encrypted: bool,
    count: Option<usize>,
}

impl Listing {
    pub(super) fn zip_header(&mut self, header: &str, count: &str) -> Result<()> {
        if !header.starts_with("Archive:  ") {
            return Err(FAILED);
        }
        let (_, n) = count
            .strip_prefix("Zip file size: ")
            .and_then(|v| v.split_once(" bytes, number of entries: "))
            .ok_or(FAILED)?;
        self.count = Some(n.parse().map_err(|_| FAILED)?);
        Ok(())
    }

    pub(super) fn push(&mut self, line: &str, archive: &str) -> Result<()> {
        let (directory, raw) = if self.count.is_some() {
            let ([mode, _, _, size, flags, compressed, _, _], name) = fields(line)?;
            if !size.bytes().all(|b| b.is_ascii_digit())
                || !compressed.bytes().all(|b| b.is_ascii_digit())
                || name
                    .as_bytes()
                    .windows(2)
                    .any(|w| w[0] == b'^' && (b'?'..=b'_').contains(&w[1]))
            {
                return Err(UNSAFE);
            }
            match flags.as_bytes().first() {
                Some(b'B' | b'T') => self.encrypted = true,
                Some(b'b' | b't') => {}
                _ => return Err(UNSAFE),
            }
            (permissions(mode, true)?, name.to_owned())
        } else {
            let ([mode, _, size, _, _], quoted) = fields(line)?;
            if !size.bytes().all(|b| b.is_ascii_digit()) {
                return Err(UNSAFE);
            }
            let dir = permissions(mode, false)?;
            let name = tar_name(quoted)?;
            if dir && name == "./" {
                if self.names.insert(".".to_owned(), true).is_some() {
                    return Err(UNSAFE);
                }
                return Ok(());
            }
            (dir, name.trim_start_matches("./").to_owned())
        };
        if raw.ends_with('/') != directory {
            return Err(UNSAFE);
        }
        let name = raw.strip_suffix('/').unwrap_or(&raw);
        if name.len() >= 4096
            || !relative(name)
            || name.as_bytes().get(1) == Some(&b':')
            || archive.rsplit('/').next() == Some(name)
            || self.names.insert(name.to_owned(), directory).is_some()
        {
            return Err(UNSAFE);
        }
        Ok(())
    }

    pub(super) fn finish(self) -> Result<bool> {
        if self.count.is_some_and(|n| n != self.names.len()) {
            return Err(UNSAFE);
        }
        // A file may be listed after its descendants.
        for name in self.names.keys() {
            for (offset, _) in name.match_indices('/') {
                if self.names.get(&name[..offset]) == Some(&false) {
                    return Err(UNSAFE);
                }
            }
        }
        Ok(self.encrypted)
    }
}
