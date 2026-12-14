//! File encodings for the editor. Inputs may split a code point. Each
//! successful push appends complete characters, including the final flush.
//! Discard the converter and its output on any error.
mod detect;
mod single;
#[cfg(test)]
mod tests;

pub use detect::SAMPLE;
use encoding_rs::{DecoderResult, EncoderResult, Encoding, UTF_8};

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    InvalidEncoding,
    Binary,
    InvalidText,
    Unrepresentable,
}

// Public editor choices, independent of Encoding Standard aliases.
const NAMES: [&str; 32] = [
    "utf-8",
    "utf-16le",
    "utf-16be",
    "gb18030",
    "gbk",
    "big5",
    "shift_jis",
    "euc-jp",
    "euc-kr",
    "iso-8859-1",
    "iso-8859-15",
    "windows-1252",
    "iso-8859-2",
    "windows-1250",
    "iso-8859-5",
    "windows-1251",
    "koi8-r",
    "koi8-u",
    "iso-8859-7",
    "windows-1253",
    "iso-8859-9",
    "windows-1254",
    "iso-8859-8",
    "windows-1255",
    "iso-8859-6",
    "windows-1256",
    "iso-8859-4",
    "iso-8859-13",
    "windows-1257",
    "windows-1258",
    "tis-620",
    "windows-874",
];

fn label(name: &str) -> Result<&'static str, Error> {
    NAMES
        .iter()
        .copied()
        .find(|&s| s == name)
        .ok_or(Error::InvalidEncoding)
}

fn signature(name: &str) -> &'static [u8] {
    match name {
        "utf-8" => b"\xef\xbb\xbf",
        "utf-16le" => b"\xff\xfe",
        "utf-16be" => b"\xfe\xff",
        _ => &[],
    }
}

pub struct Decoder {
    name: &'static str,
    bom: bool,
    prefix: &'static [u8],
    codec: Option<encoding_rs::Decoder>,
    gbk_lead: bool,
}

impl Decoder {
    fn selected(name: &'static str, bom: bool) -> Result<Self, Error> {
        let codec = if single::exact(name) {
            None
        } else {
            let encoding = Encoding::for_label(name.as_bytes()).ok_or(Error::InvalidEncoding)?;
            Some(encoding.new_decoder_without_bom_handling())
        };
        Ok(Self {
            name,
            bom,
            prefix: if bom { signature(name) } else { &[] },
            codec,
            gbk_lead: false,
        })
    }

    pub fn encoding(&self) -> &'static str {
        self.name
    }

    pub fn bom(&self) -> bool {
        self.bom
    }

    pub fn push(&mut self, input: &[u8], last: bool, out: &mut Vec<u8>) -> Result<(), Error> {
        let skip = self.prefix.len().min(input.len());
        if self.prefix[..skip] != input[..skip] || (last && self.prefix.len() > skip) {
            return Err(Error::InvalidText);
        }
        self.prefix = &self.prefix[skip..];
        let input = &input[skip..];
        // encoding_rs uses its GB18030 decoder for both labels. GBK forbids
        // the four-byte extension, including when the lead ends a chunk.
        if self.name == "gbk" {
            for &byte in input {
                if self.gbk_lead && byte.is_ascii_digit() {
                    return Err(Error::InvalidText);
                }
                self.gbk_lead = !self.gbk_lead && byte > 0x80;
            }
        }
        let start = out.len();
        if let Some(codec) = &mut self.codec {
            let bound = codec
                .max_utf8_buffer_length_without_replacement(input.len())
                .ok_or(Error::InvalidText)?;
            out.resize(start + bound, 0);
            let (result, read, written) =
                codec.decode_to_utf8_without_replacement(input, &mut out[start..], last);
            out.truncate(start + written);
            if !matches!(result, DecoderResult::InputEmpty) || read != input.len() {
                return Err(Error::InvalidText);
            }
        } else {
            for &byte in input {
                let ch = single::decode(self.name, byte).ok_or(Error::InvalidText)?;
                out.extend_from_slice(ch.encode_utf8(&mut [0; 4]).as_bytes());
            }
        }
        if out[start..].contains(&0) {
            return Err(Error::Binary);
        }
        Ok(())
    }
}

pub struct Encoder {
    name: &'static str,
    prefix: &'static [u8],
    utf8: encoding_rs::Decoder,
    text: String,
}

impl Encoder {
    pub fn new(name: &str, bom: bool) -> Result<Self, Error> {
        let name = label(name)?;
        let prefix = if bom { signature(name) } else { &[] };
        if bom && prefix.is_empty() {
            return Err(Error::InvalidEncoding);
        }
        Ok(Self {
            name,
            prefix,
            utf8: UTF_8.new_decoder_without_bom_handling(),
            text: String::new(),
        })
    }

    pub fn push(&mut self, input: &[u8], last: bool, out: &mut Vec<u8>) -> Result<(), Error> {
        self.text.clear();
        self.text.reserve(
            self.utf8
                .max_utf8_buffer_length_without_replacement(input.len())
                .ok_or(Error::InvalidText)?,
        );
        let (result, read) =
            self.utf8
                .decode_to_string_without_replacement(input, &mut self.text, last);
        if !matches!(result, DecoderResult::InputEmpty) || read != input.len() {
            return Err(Error::InvalidText);
        }
        if self.text.contains('\0') {
            return Err(Error::Unrepresentable);
        }
        out.extend_from_slice(self.prefix);
        self.prefix = &[];
        match self.name {
            "utf-8" => out.extend_from_slice(self.text.as_bytes()),
            "utf-16le" => out.extend(self.text.encode_utf16().flat_map(u16::to_le_bytes)),
            "utf-16be" => out.extend(self.text.encode_utf16().flat_map(u16::to_be_bytes)),
            name if single::exact(name) => {
                for ch in self.text.chars() {
                    out.push(single::encode(name, ch).ok_or(Error::Unrepresentable)?);
                }
            }
            name => write_legacy(name, &self.text, out)?,
        }
        Ok(())
    }
}

// All selectable legacy encoders are stateless between Unicode scalars.
// Verify each encoded chunk while the input is still available. Some legal
// mappings (e.g. the Shift JIS yen sign) decode to a different character.
fn write_legacy(name: &str, text: &str, out: &mut Vec<u8>) -> Result<(), Error> {
    let encoding = Encoding::for_label(name.as_bytes()).ok_or(Error::InvalidEncoding)?;
    let mut encoder = encoding.new_encoder();
    let start = out.len();
    out.reserve(
        encoder
            .max_buffer_length_from_utf8_without_replacement(text.len())
            .ok_or(Error::Unrepresentable)?,
    );
    let (result, read) = encoder.encode_from_utf8_to_vec_without_replacement(text, out, true);
    if !matches!(result, EncoderResult::InputEmpty)
        || read != text.len()
        || encoding
            .decode_without_bom_handling_and_without_replacement(&out[start..])
            .as_deref()
            != Some(text)
    {
        return Err(Error::Unrepresentable);
    }
    Ok(())
}
