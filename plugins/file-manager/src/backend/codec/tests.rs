use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct Case {
    encoding: String,
    text: String,
    hex: String,
}

impl Case {
    fn bytes(&self) -> Vec<u8> {
        (0..self.hex.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&self.hex[i..i + 2], 16).unwrap())
            .collect()
    }
}

#[derive(Deserialize)]
struct Cases {
    samples: Vec<Case>,
    paragraphs: Vec<Case>,
}

fn cases() -> Cases {
    // Synthetic text encoded independently with Python's standard codecs.
    serde_json::from_str(include_str!("samples.json")).unwrap()
}

fn open(choice: &str, bytes: &[u8], chunk: usize) -> Result<(&'static str, bool, String), Error> {
    let mut decoder = Decoder::new(bytes, choice, None, true)?;
    let mut text = Vec::new();
    for part in bytes.chunks(chunk) {
        let start = text.len();
        decoder.push(part, false, &mut text)?;
        assert!(std::str::from_utf8(&text[start..]).is_ok());
    }
    decoder.push(&[], true, &mut text)?;
    Ok((
        decoder.encoding(),
        decoder.bom(),
        String::from_utf8(text).unwrap(),
    ))
}

fn save(name: &str, bom: bool, bytes: &[u8], chunk: usize) -> Result<Vec<u8>, Error> {
    let mut encoder = Encoder::new(name, bom)?;
    let mut result = Vec::new();
    for part in bytes.chunks(chunk) {
        encoder.push(part, false, &mut result)?;
    }
    encoder.push(&[], true, &mut result)?;
    Ok(result)
}

#[test]
fn every_editor_choice_reopens_edited_text_across_byte_boundaries() {
    let samples = cases().samples;
    assert_eq!(samples.len(), NAMES.len());
    for name in NAMES {
        let case = samples.iter().find(|c| c.encoding == name).unwrap();
        let original = case.bytes();
        let (used, bom, text) = open(name, &original, 1).unwrap();
        assert_eq!(used, name);
        assert!(!bom);
        assert_eq!(case.text, text);
        assert_eq!(
            save(name, bom, text.as_bytes(), 1).unwrap(),
            original,
            "{name}"
        );
        let edited = text + "Edited\r\n";
        let changed = save(name, bom, edited.as_bytes(), 3).unwrap();
        assert_eq!(open(name, &changed, 5).unwrap().2, edited);
        assert_eq!(save(name, false, b"x\0y", 1), Err(Error::Unrepresentable));
        let emoji = save(name, false, "😀".as_bytes(), 1);
        if matches!(name, "utf-8" | "utf-16le" | "utf-16be" | "gb18030") {
            assert_eq!(open(name, &emoji.unwrap(), 1).unwrap().2, "😀");
        } else {
            assert_eq!(emoji, Err(Error::Unrepresentable), "{name}");
        }
    }
}

#[test]
fn automatic_detection_on_independent_paragraphs_and_short_samples() {
    let cases = cases();
    for p in cases.paragraphs {
        let (_, bom, text) = open("auto", &p.bytes(), 17).unwrap();
        assert!(!bom);
        assert_eq!(text, p.text, "{}", p.encoding);
    }
    let correct = cases
        .samples
        .iter()
        .filter(|s| open("auto", &s.bytes(), 3).is_ok_and(|v| v.2 == s.text))
        .count();
    eprintln!("auto detected {correct}/32 short samples");
    assert!(correct >= 26, "short samples correctly detected: {correct}");
}

#[test]
fn unicode_signatures_are_consumed_once_and_line_endings_preserved() {
    for (name, prefix) in [
        ("utf-8", &b"\xef\xbb\xbf"[..]),
        ("utf-16le", b"\xff\xfe"),
        ("utf-16be", b"\xfe\xff"),
    ] {
        for text in [
            "",
            "\u{feff}A",
            "First\r\nSecond\nThird\rFourth",
            "😀\r\n中文",
        ] {
            let body = save(name, false, text.as_bytes(), 1).unwrap();
            let raw = [prefix, &body].concat();
            assert_eq!(save(name, true, text.as_bytes(), 1).unwrap(), raw);
            for choice in ["auto", name] {
                assert_eq!(
                    open(choice, &raw, 1).unwrap(),
                    (name, true, text.to_owned())
                );
            }
        }
        let raw = save(name, false, b"Without signature", 3).unwrap();
        assert_eq!(
            open("auto", &raw, 1).unwrap(),
            (name, false, "Without signature".into())
        );
    }
    assert_eq!(open("auto", &[], 1).unwrap(), ("utf-8", false, "".into()));
    assert_eq!(
        open("iso-8859-1", b"\xef\xbb\xbf", 1).unwrap(),
        ("iso-8859-1", false, "ï»¿".into())
    );
}

#[test]
fn strict_legacy_labels_are_distinct_from_windows_aliases() {
    for name in ["windows-1252", "windows-1254", "windows-874"] {
        assert_eq!(open(name, &[0x80], 1).unwrap().2, "€");
    }
    for name in ["iso-8859-1", "iso-8859-9"] {
        assert_eq!(open(name, &[0x80], 1).unwrap().2, "\u{80}");
    }
    assert_eq!(open("tis-620", &[0x80], 1), Err(Error::InvalidText));
    assert_eq!(
        save("iso-8859-9", false, "Ð".as_bytes(), 1),
        Err(Error::Unrepresentable)
    );
    assert_eq!(
        save("shift_jis", false, "¥".as_bytes(), 1),
        Err(Error::Unrepresentable)
    );
    assert_eq!(
        save("windows-1258", false, "Tiếng Việt".as_bytes(), 1),
        Err(Error::Unrepresentable)
    );
    let mut valid = 0;
    for name in NAMES.into_iter().filter(|name| {
        Encoding::for_label(name.as_bytes())
            .unwrap()
            .is_single_byte()
    }) {
        for byte in 0..=255u8 {
            if let Ok((_, _, text)) = open(name, &[byte], 1) {
                assert_eq!(
                    save(name, false, text.as_bytes(), 1).unwrap(),
                    [byte],
                    "{name} {byte:02x}"
                );
                valid += 1;
            }
        }
    }
    // 23 tables of 256 entries, excluding 23 NULs and 148 undefined bytes.
    assert_eq!(valid, 23 * 255 - 148);
}

#[test]
fn gbk_excludes_four_byte_extensions_even_when_split() {
    for (bytes, expected) in [(b"\x81\x30\x81\x30", "\u{80}"), (b"\x94\x39\xfc\x36", "😀")] {
        for chunk in 1..=4 {
            assert_eq!(open("gbk", bytes, chunk), Err(Error::InvalidText));
            assert_eq!(open("gb18030", bytes, chunk).unwrap().2, expected);
            assert_eq!(
                save("gb18030", false, expected.as_bytes(), chunk).unwrap(),
                bytes
            );
        }
    }
    for name in ["gbk", "gb18030"] {
        for bytes in [&b"\x80"[..], b"\xa2\xe3"] {
            assert_eq!(open(name, bytes, 1).unwrap().2, "€");
        }
    }
    assert_eq!(save("gbk", false, "€".as_bytes(), 1).unwrap(), b"\x80");
    assert_eq!(
        save("gb18030", false, "€".as_bytes(), 1).unwrap(),
        b"\xa2\xe3"
    );
}

#[test]
fn rejects_bad_requests_binary_and_truncated_characters_including_late_errors() {
    for invalid in ["UTF-8", "", "utf8", "latin1", "unsupported"] {
        assert_eq!(open(invalid, b"", 1), Err(Error::InvalidEncoding));
    }
    for (name, bom) in [("auto", false), ("gbk", true), ("unknown", false)] {
        assert_eq!(save(name, bom, b"text", 1), Err(Error::InvalidEncoding));
    }
    for (name, bytes) in [
        ("utf-8", &b"\xc0\x80"[..]),
        ("utf-16le", b"\xff\xfe\x00\xd8"),
        ("utf-16be", b"\x00"),
        ("gb18030", b"\x81\x30\x81"),
        ("gbk", b"\x81"),
        ("big5", b"\xa4"),
        ("shift_jis", b"\x82"),
        ("euc-kr", b"\x81"),
    ] {
        assert_eq!(open(name, bytes, 1), Err(Error::InvalidText), "{name}");
    }
    for bytes in [&b"\x00\x00\xff\xff"[..], b"\xff\xfe\0\0", b"a\0b"] {
        assert_eq!(open("auto", bytes, 1), Err(Error::Binary));
    }
    for bad in [&b"\xf0\x9f"[..], b"\xff", b"\xed\xa0\x80"] {
        assert_eq!(save("gb18030", false, bad, 1), Err(Error::InvalidText));
    }
    let mut late = vec![b'a'; 65535];
    late.extend_from_slice("😀".as_bytes());
    assert_eq!(open("auto", &late, 32768).unwrap().2.as_bytes(), late);
    late.push(0xff);
    assert_eq!(open("auto", &late, 32768), Err(Error::InvalidText));
    assert_eq!(open("iso-8859-1", &late, 32768).unwrap().0, "iso-8859-1");
}

#[test]
fn detection_honours_chinese_hints_without_overriding_unicode_or_manual_choices() {
    let raw = cases()
        .samples
        .into_iter()
        .find(|c| c.encoding == "gbk")
        .unwrap()
        .bytes();
    for hint in ["gbk", "gb18030"] {
        let decoder = Decoder::new(&raw, "auto", Some(hint), true).unwrap();
        assert_eq!(decoder.encoding(), hint);
        assert_eq!(
            Decoder::new(b"plain", "auto", Some(hint), true)
                .unwrap()
                .encoding(),
            "utf-8"
        );
        assert_eq!(
            Decoder::new(&raw, "big5", Some(hint), true)
                .unwrap()
                .encoding(),
            "big5"
        );
    }
    assert!(matches!(
        Decoder::new(&raw, "auto", Some("invalid"), true),
        Err(Error::InvalidEncoding)
    ));
    // The first sample is a prefix. A valid lead byte at the boundary
    // cannot be rejected until we see its continuation or EOF.
    let mut partial = raw;
    partial.push(0x81);
    let mut decoder = Decoder::new(&partial, "auto", Some("gbk"), false).unwrap();
    decoder.push(&partial, false, &mut Vec::new()).unwrap();
    assert_eq!(
        decoder.push(&[], true, &mut Vec::new()),
        Err(Error::InvalidText)
    );
}

#[test]
fn gb18030_streams_sixteen_mib_in_bounded_chunks() {
    // 16 MiB of repeated "中国😀". Offset successive blocks by one byte to
    // exercise each split of the GB18030 and UTF-8 sequences independently.
    const SIZE: usize = 16 * 1024 * 1024;
    let pattern = b"\xd6\xd0\xb9\xfa\x94\x39\xfc\x36";
    let raw = pattern.repeat(SAMPLE / pattern.len() + 2);
    let mut decoder = Decoder::new(&raw[..SAMPLE], "gb18030", None, false).unwrap();
    let mut encoder = Encoder::new("gb18030", false).unwrap();
    let mut text = Vec::new();
    let mut encoded = Vec::new();
    let mut written = 0;
    for offset in (0..SIZE).step_by(SAMPLE - 1) {
        let start = offset % pattern.len();
        let length = (SIZE - offset).min(SAMPLE - 1);
        text.clear();
        decoder
            .push(
                &raw[start..start + length],
                offset + length == SIZE,
                &mut text,
            )
            .unwrap();
        encoded.clear();
        for chunk in text.chunks(SAMPLE - 3) {
            encoder.push(chunk, false, &mut encoded).unwrap();
        }
        let start = written % pattern.len();
        assert_eq!(encoded, raw[start..start + encoded.len()]);
        written += encoded.len();
    }
    encoded.clear();
    encoder.push(&[], true, &mut encoded).unwrap();
    assert!(encoded.is_empty());
    assert_eq!(written, SIZE);
}
