// rsync --info=progress2 refreshes a single line with CR. A channel packet
// may contain several updates, or end in the middle of one. Keep only the
// short numeric prefix and publish the highest byte count, never raw output.
#[derive(Default)]
pub(super) struct Rsync {
    line: Vec<u8>,
    skip: bool,
    pub(super) bytes: u64,
}

impl Rsync {
    pub(super) fn feed(&mut self, data: &[u8]) -> Option<u64> {
        let previous = self.bytes;
        for &b in data {
            match b {
                b'\r' | b'\n' => {
                    self.skip = false;
                    self.line.clear();
                }
                _ if self.skip => (),
                _ if self.line.len() == 96 => self.skip = true,
                _ => {
                    self.line.push(b);
                    // Do not wait for the next CR: it can arrive seconds later.
                    if b == b's' && self.line.ends_with(b"B/s") {
                        if let Some(count) = parse(&self.line) {
                            self.bytes = self.bytes.max(count);
                        }
                        self.skip = true;
                    }
                }
            }
        }
        (self.bytes > previous).then_some(self.bytes)
    }
}

fn parse(line: &[u8]) -> Option<u64> {
    let mut parts = std::str::from_utf8(line).ok()?.split_ascii_whitespace();
    let bytes = parts.next()?.parse::<u64>().ok()?;
    let percent = parts.next()?.strip_suffix('%')?.parse::<u8>().ok()?;
    let speed = parts.next()?.strip_suffix("B/s")?;
    if percent > 100 || !speed.as_bytes().first()?.is_ascii_digit() || parts.next().is_some() {
        return None;
    }
    Some(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_fragmented_updates_before_the_next_carriage_return() {
        let mut p = Rsync::default();
        assert_eq!(p.feed(b"\r        327"), None);
        assert_eq!(p.feed(b"68   2%    0.00kB/"), None);
        assert_eq!(p.feed(b"s    0:00:00"), Some(32768));
        assert_eq!(p.feed(b"\r 65536  4% 1.00MB/s  0:00:01\r 1234567 100% 0.99MB/s  0:00:00 (xfr#5, to-chk=0/10)\n"), Some(1234567));
        assert_eq!(p.feed(b"\r 65536  4% 1.00MB/s  0:00:01"), None);
        assert_eq!(p.bytes, 1234567);
    }

    #[test]
    fn drops_noise_oversized_lines_and_invalid_counts() {
        let mut p = Rsync::default();
        assert_eq!(p.feed(&[b' '; 65536]), None);
        assert!(p.line.len() <= 96);
        assert_eq!(p.feed(b"999 100% 1.00MB/s\n"), None);
        assert_eq!(
            p.feed(b"some-filename\r\n100 100% notes\n777 101% 1.0MB/s\r"),
            None
        );
        assert_eq!(p.feed(b"18446744073709551616 100% 1.00kB/s\n"), None);
        assert_eq!(
            p.feed(b"\xff\r 4294967297  99%  1.50GB/s"),
            Some(4294967297)
        );
    }
}
