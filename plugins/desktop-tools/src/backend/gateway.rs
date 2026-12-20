use crate::{Endpoint, Grant, Identity};
use std::{
    collections::HashSet,
    env,
    fmt::Write,
    io::{self, ErrorKind::InvalidData},
};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub fn address() -> Option<Endpoint> {
    let host = env::var("NEXUS_GUACD_HOST").ok()?.trim().to_owned();
    let port = match env::var("NEXUS_GUACD_PORT") {
        Ok(value) => value.parse().ok()?,
        Err(env::VarError::NotPresent) => 4822,
        _ => return None,
    };
    (!host.is_empty() && port != 0).then_some((host, port))
}

fn instruction(fields: &[&str]) -> String {
    let mut out = String::new();
    for field in fields {
        if !out.is_empty() {
            out.push(',');
        }
        let _ = write!(out, "{}.{field}", field.chars().count());
    }
    out.push(';');
    out
}

// guacd counts Unicode scalar values, not bytes. Only interpret handshake
// instructions and leave the buffered display stream intact.
pub async fn read(reader: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<String>> {
    let mut args = Vec::new();
    let mut remaining = 64 << 10;
    while args.len() < 512 {
        let mut count = 0;
        for index in 0..=5 {
            let b = reader.read_u8().await?;
            if b == b'.' && index > 0 {
                break;
            }
            if !b.is_ascii_digit() || index == 5 {
                return Err(InvalidData.into());
            }
            count = count * 10 + usize::from(b - b'0');
        }
        if count > remaining {
            return Err(InvalidData.into());
        }
        remaining -= count;
        let mut bytes = Vec::with_capacity(count);
        for _ in 0..count {
            let b = reader.read_u8().await?;
            let len = match b {
                0..=127 => 1,
                0xc2..=0xdf => 2,
                0xe0..=0xef => 3,
                0xf0..=0xf4 => 4,
                _ => return Err(InvalidData.into()),
            };
            bytes.push(b);
            for _ in 1..len {
                bytes.push(reader.read_u8().await?);
            }
        }
        args.push(String::from_utf8(bytes).map_err(|_| InvalidData)?);
        match reader.read_u8().await? {
            b';' => return Ok(args),
            b',' => {}
            _ => return Err(InvalidData.into()),
        }
    }
    Err(InvalidData.into())
}

pub async fn handshake(
    stream: &mut (impl AsyncRead + AsyncWrite + Unpin),
    g: &Grant,
    login: Identity,
) -> io::Result<Vec<u8>> {
    let p = &g.profile;
    stream
        .write_all(instruction(&["select", &p.protocol]).as_bytes())
        .await?;
    let args = read(stream).await?;
    if args.len() < 2 || args[0] != "args" {
        return Err(InvalidData.into());
    }
    let rdp = p.protocol == "rdp";
    let pin = if rdp {
        let fp = g.fingerprint.as_ref().ok_or(InvalidData)?;
        if !args.iter().any(|s| s == "cert-fingerprints") {
            return Err(InvalidData.into());
        }
        format!("sha256:{}", fp.to_ascii_lowercase())
    } else {
        String::new()
    };
    let port = p.port.to_string();
    let mut seen = HashSet::new();
    let mut connect = vec!["connect"];
    let mut timezone = false;
    for name in &args[1..] {
        if !seen.insert(name) {
            return Err(InvalidData.into());
        }
        connect.push(match name.as_str() {
            "VERSION_1_0_0" => "VERSION_1_0_0",
            field if field.starts_with("VERSION_") => {
                timezone = true;
                "VERSION_1_1_0"
            }
            "hostname" => &p.host,
            "port" => &port,
            "username" => &login.username,
            "password" => &login.password,
            "domain" if rdp => &login.domain,
            "security" if rdp => "any",
            "ignore-cert" if rdp => "false",
            "cert-fingerprints" if rdp => &pin,
            "resize-method" if rdp => "display-update",
            _ => "",
        });
    }
    let d = &g.display;
    let mut setup = instruction(&[
        "size",
        &d.width.to_string(),
        &d.height.to_string(),
        &d.dpi.to_string(),
    ]);
    setup += &instruction(&["audio", "audio/L16", "audio/L8"]);
    setup += &instruction(&["video"]);
    setup += &instruction(&["image", "image/webp", "image/png", "image/jpeg"]);
    if timezone {
        setup += &instruction(&["timezone"]);
    }
    setup += &instruction(&connect);
    stream.write_all(setup.as_bytes()).await?;
    let ready = read(stream).await?;
    if ready.len() != 2 || ready[0] != "ready" || ready[1].is_empty() {
        return Err(InvalidData.into());
    }
    Ok(instruction(&["", &ready[1]]).into_bytes())
}

// Scan each byte once, retaining only the incomplete instruction between reads.
// Commas and semicolons in a length-delimited value are ordinary content.
#[derive(Default)]
pub struct Instructions {
    pending: Vec<u8>,
    digits: usize,
    remaining: usize,
    in_value: bool,
}

impl Instructions {
    pub fn capacity(&self) -> usize {
        crate::socket::MAX_FRAME - self.pending.len()
    }

    pub fn push(&mut self, chunk: &[u8]) -> io::Result<Option<Vec<u8>>> {
        let mut end = 0;
        for &b in chunk {
            if self.pending.len() - end >= crate::socket::MAX_FRAME {
                return Err(InvalidData.into());
            }
            self.pending.push(b);
            if !self.in_value {
                if b.is_ascii_digit() && self.digits < 7 {
                    self.digits += 1;
                    self.remaining = self.remaining * 10 + usize::from(b - b'0');
                } else if b == b'.' && self.digits > 0 && self.remaining <= crate::socket::MAX_FRAME
                {
                    self.in_value = true;
                    self.digits = 0;
                } else {
                    return Err(InvalidData.into());
                }
            } else if b & 0xc0 != 0x80 {
                // Count leading bytes, then validate UTF-8 for the complete batch.
                if self.remaining > 0 {
                    self.remaining -= 1;
                } else {
                    match b {
                        b';' => end = self.pending.len(),
                        b',' => {}
                        _ => return Err(InvalidData.into()),
                    }
                    self.in_value = false;
                }
            }
        }
        if end == 0 {
            return Ok(None);
        }
        std::str::from_utf8(&self.pending[..end]).map_err(|_| InvalidData)?;
        Ok(Some(self.pending.drain(..end).collect()))
    }

    pub fn finish(self) -> io::Result<()> {
        if self.pending.is_empty() {
            Ok(())
        } else {
            Err(InvalidData.into())
        }
    }
}

pub fn is_ping(data: &[u8]) -> bool {
    let Some(payload) = data
        .strip_prefix(b"0.,4.ping,")
        .and_then(|s| s.strip_suffix(b";"))
    else {
        return false;
    };
    let Some(dot) = payload.iter().position(|b| *b == b'.') else {
        return false;
    };
    let value = &payload[dot + 1..];
    !value.is_empty()
        && value.len() <= 20
        && value.iter().all(u8::is_ascii_digit)
        && value.len().to_string().as_bytes() == &payload[..dot]
}
