use crate::protocol::{quote, Peer};
use std::net::IpAddr;

// Only the pinned public identity is passed to the source machine. The
// source needs its own noninteractive SSH authorization on this peer.
pub(super) fn supported(peer: &Peer) -> bool {
    let host = plain_host(&peer.host);
    let user = peer.user.as_bytes();
    !peer.indirect
        && peer.port != 0
        && !peer.key.is_empty()
        && !peer.key.contains(char::is_control)
        && user.len() <= 128
        && user
            .first()
            .is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_')
        && user
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(b))
        && (host.parse::<IpAddr>().is_ok()
            || (host
                .as_bytes()
                .first()
                .is_some_and(u8::is_ascii_alphanumeric)
                && host
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))))
}

fn plain_host(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(host)
}

pub(super) fn known_host(peer: &Peer) -> String {
    let mut host = plain_host(&peer.host).to_ascii_lowercase();
    if peer.port != 22 {
        host = format!("[{host}]:{}", peer.port);
    }
    format!("{host} {}\n", peer.key)
}

// Decide from lstat on the active source connection. Neither a directory
// nor a symlink root is ever passed to the legacy SCP protocol.
pub(super) fn methods(method: &str, directory: bool) -> &'static [&'static str] {
    match method {
        "local" => &["local"],
        "auto" if !directory => &["rsync", "scp"],
        "auto" | "rsync" => &["rsync"],
        "scp" if !directory => &["scp"],
        _ => &[],
    }
}

pub(super) fn commands(
    peer: &Peer,
    method: &str,
    pin: &str,
    from: &str,
    directory: &str,
    tree: bool,
) -> (String, String) {
    let payload = format!("{directory}/payload");
    if method == "local" {
        let source = quote(from);
        return (
            format!(
                "command -v cp >/dev/null && test -d {} && test -r {source} && test ! -L {source}",
                quote(directory)
            ),
            format!("exec cp -a -- {source} {}", quote(&payload)),
        );
    }
    let host = plain_host(&peer.host);
    let remote = quote(&format!("{}@{host}", peer.user));
    let target = if host.contains(':') {
        format!("{}@[{host}]", peer.user)
    } else {
        format!("{}@{host}", peer.user)
    };
    let port = peer.port;
    let options = format!("-F /dev/null -o BatchMode=yes -o IdentityAgent=none -o IdentitiesOnly=yes -o ForwardAgent=no -o ClearAllForwardings=yes -o PreferredAuthentications=publickey -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null -o UpdateHostKeys=no -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o UserKnownHostsFile={pin}");
    let ssh = format!("ssh {options} -p {port}");
    let check = format!("test -d {}", quote(directory));
    let source = quote(from);
    if method == "rsync" {
        let probe = "rsync -s --version >/dev/null";
        let test = quote(&format!("{check} && {probe}"));
        let destination = quote(&format!("{target}:{payload}"));
        // A trailing slash names the contents, including dotfiles, without
        // introducing another directory level. -l copies links as links.
        let (locale, tree_options, source) = if tree {
            // Probe only the local sender. Unsupported options expand to
            // nothing before exec; there is no second remote connection.
            let flags = "--info=progress2 --no-human-readable";
            let options = format!(
                " -rlpt --specials $(rsync {flags} --version >/dev/null 2>&1 && printf '%s' '{flags}')"
            );
            ("LC_ALL=C ", options, quote(&format!("{from}/")))
        } else {
            ("", String::new(), source)
        };
        (
            format!(
                "{probe} && test ! -L {} && {ssh} {remote} {test}",
                quote(from)
            ),
            format!(
                "{locale}exec rsync -s -W --inplace{tree_options} -e {} -- {source} {destination}",
                quote(&ssh)
            ),
        )
    } else {
        // Legacy SCP interprets the destination path a second time through
        // the target shell. rsync -s above passes it through its protocol.
        let probe = r#"command -v scp >/dev/null && case "$(LC_ALL=C scp -O 2>&1)" in "usage: scp "*) true;; *) false;; esac"#;
        let test = quote(&format!("{check} && command -v scp >/dev/null"));
        let destination = quote(&format!("{target}:{}", quote(&payload)));
        (
            format!("{probe} && {ssh} {remote} {test}"),
            format!("exec scp -O {options} -P {port} -- {source} {destination}"),
        )
    }
}
