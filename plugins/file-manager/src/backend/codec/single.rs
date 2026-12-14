//! Web codecs alias these labels to Windows code pages. A manual choice
//! must preserve the controls in ISO-8859-1 and ISO-8859-9 and reject gaps in TIS-620.
const TURKISH: [(u8, char); 6] = [
    (0xd0, 'Ğ'),
    (0xdd, 'İ'),
    (0xde, 'Ş'),
    (0xf0, 'ğ'),
    (0xfd, 'ı'),
    (0xfe, 'ş'),
];

pub(super) fn exact(name: &str) -> bool {
    matches!(name, "iso-8859-1" | "iso-8859-9" | "tis-620")
}

pub(super) fn decode(name: &str, byte: u8) -> Option<char> {
    match name {
        "iso-8859-1" => Some(char::from(byte)),
        "iso-8859-9" => Some(
            TURKISH
                .iter()
                .find(|pair| pair.0 == byte)
                .map_or(char::from(byte), |pair| pair.1),
        ),
        "tis-620" => match byte {
            0..=0x7f => Some(char::from(byte)),
            0xa1..=0xda | 0xdf..=0xfb => char::from_u32(0xd60 + u32::from(byte)),
            _ => None,
        },
        _ => None,
    }
}

pub(super) fn encode(name: &str, c: char) -> Option<u8> {
    let byte = match name {
        "iso-8859-9" => TURKISH
            .iter()
            .find(|pair| pair.1 == c)
            .map(|pair| pair.0)
            .or_else(|| u8::try_from(c).ok())?,
        "tis-620" if c >= '\u{e01}' => u8::try_from(u32::from(c) - 0xd60).ok()?,
        _ => u8::try_from(c).ok()?,
    };
    (decode(name, byte) == Some(c)).then_some(byte)
}
