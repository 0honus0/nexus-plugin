use crate::{Context, Service};
use nexus_plugin::{Problem, Response};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::SystemTime;

const WINDOW_MS: u64 = 10_000;
const SAMPLE_MAX_AGE_MS: u64 = 3_000;
const UNAVAILABLE: Problem = Problem(502, "SSH_TOOLS_STATUS_UNAVAILABLE");

#[derive(Default)]
pub(super) struct Sample {
    at: u64,
    total: f64,
    idle: f64,
    device: String,
    rx: f64,
    tx: f64,
}

fn closed(reply: &Response) -> bool {
    matches!(reply, Ok((200, _)))
        || matches!(reply, Ok((404, body)) if body["code"] == "SSH_CONNECTION_CLOSED")
}

impl Service {
    pub(super) fn stop_sampling(&mut self, host: &dyn Context) {
        for handle in self.pending_samples.drain() {
            let reply = host.ssh("status.close", json!({"handle":handle}));
            self.cleanup_unconfirmed |= !closed(&reply);
        }
        self.samples.clear();
    }

    pub(super) fn end_sampling(
        &mut self,
        host: &dyn Context,
        method: &str,
        handle: &str,
    ) -> Response {
        self.samples.remove(handle);
        let reply = host.ssh(method, json!({"handle":handle}));
        if closed(&reply) {
            self.pending_samples.remove(handle);
        }
        reply
    }

    pub(super) fn status(&mut self, host: &dyn Context, handle: &str) -> Response {
        let reply = host.ssh("status.poll", json!({"handle":handle}));
        // The first poll may start work before there is any rate baseline.
        // A lost reply can also hide an accepted sample.
        if matches!(reply, Ok((202, _))) {
            self.pending_samples.insert(handle.into());
            return reply;
        }
        // A 409 can come from the SSH provider before it reaches the
        // sampler. The handle still owns any earlier 202 in that case.
        if reply.is_err()
            || matches!(&reply, Ok((409, body)) if body["code"] == "SSH_OPERATION_CANCELLED"
                || body["code"] == "SSH_CONNECTION_CLOSED" && self.pending_samples.contains(handle))
        {
            if !closed(&self.end_sampling(host, "status.close", handle)) {
                self.pending_samples.insert(handle.into());
            }
            return reply;
        }
        self.pending_samples.remove(handle);
        // Failed, expired and malformed samples interrupt the rate baseline.
        let previous = self.samples.remove(handle);
        let (code, data) = reply?;
        if matches!(code, 502 | 504) && data["code"] == "SSH_STATUS_UNAVAILABLE" {
            return Ok((code, json!({"code":UNAVAILABLE.1})));
        }
        if code != 200 {
            return Ok((code, data));
        }
        let now = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_err(|_| UNAVAILABLE)?
            .as_millis() as u64;
        self.samples
            .retain(|_, sample| now.saturating_sub(sample.at) <= WINDOW_MS);
        let at = data["timestamp"].as_u64().ok_or(UNAVAILABLE)?;
        if at > now || now - at > SAMPLE_MAX_AGE_MS {
            return Ok((202, json!({})));
        }
        let raw = data["sample"].as_str().ok_or(UNAVAILABLE)?;
        let (report, current) = parse(raw, at, previous.as_ref()).ok_or(UNAVAILABLE)?;
        self.samples.insert(handle.into(), current);
        Ok((200, report))
    }
}

fn number(text: &str) -> Option<f64> {
    text.parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() && *n >= 0.0)
}

fn percent(part: f64, total: f64) -> f64 {
    ((part / total).clamp(0.0, 1.0) * 1000.0).round() / 10.0
}

fn parse(raw: &str, at: u64, previous: Option<&Sample>) -> Option<(Value, Sample)> {
    let mut sample = Sample {
        at,
        ..Default::default()
    };
    let mut report = json!({"timestamp":at});
    let mut section = "";
    let mut default_device = "";
    let mut mem = HashMap::new();
    let mut devices = HashMap::new();
    for line in raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
        if line.starts_with("__") && line.ends_with("__") {
            section = line;
            continue;
        }
        let fields: Vec<_> = line.split_whitespace().collect();
        match section {
            "__OS__" => {
                if let Some(name) = line.strip_prefix("PRETTY_NAME=").filter(|s| s.len() <= 512) {
                    report["osName"] = json!(name.trim_matches(['"', '\'']));
                }
            }
            "__MODEL__" if line.len() <= 512 => report["cpuModel"] = json!(line),
            "__CPU__" if fields.len() >= 5 && fields[0] == "cpu" => {
                for (i, field) in fields.iter().skip(1).take(8).enumerate() {
                    let n = number(field)?;
                    sample.total += n;
                    if i == 3 || i == 4 {
                        sample.idle += n;
                    }
                }
            }
            "__MEMORY__" if fields.len() > 1 => {
                if let Some(value) = number(fields[1]) {
                    mem.insert(fields[0].trim_end_matches(':'), value * 1024.0);
                }
            }
            "__DISK__" if fields.len() >= 6 && fields.last() == Some(&"/") => {
                if let (Some(total), Some(used)) =
                    (number(fields[1]).filter(|n| *n > 0.0), number(fields[2]))
                {
                    report["diskTotal"] = json!(total * 1024.0);
                    report["diskUsed"] = json!(used * 1024.0);
                    report["diskPercent"] = json!(percent(used, total));
                }
            }
            "__LOAD__" if fields.len() >= 3 => {
                if let (Some(a), Some(b), Some(c)) =
                    (number(fields[0]), number(fields[1]), number(fields[2]))
                {
                    report["loadAvg"] = json!([a, b, c]);
                }
            }
            "__ROUTE__" if fields.get(1) == Some(&"00000000") => default_device = fields[0],
            "__NET__" => {
                let Some((name, counters)) = line.split_once(':') else {
                    continue;
                };
                if name == "lo" || name.is_empty() || name.len() > 128 {
                    continue;
                }
                let mut values = counters.split_whitespace();
                if let (Some(rx), Some(tx)) = (
                    values.next().and_then(number),
                    values.nth(7).and_then(number),
                ) {
                    devices.insert(name, (rx, tx));
                    if sample.device.is_empty() {
                        sample.device = name.into();
                    }
                }
            }
            _ => {}
        }
    }
    if sample.total <= 0.0 || !sample.total.is_finite() {
        return None;
    }
    // Missing memory counters are not zero. Older kernels may omit
    // MemAvailable; only use their fallback when all components arrived.
    let bytes = |key: &str| mem.get(key).copied().filter(|n| n.is_finite());
    let available = bytes("MemAvailable")
        .or_else(|| Some(bytes("MemFree")? + bytes("Buffers")? + bytes("Cached")?));
    for (key, total, free) in [
        ("mem", bytes("MemTotal"), available),
        ("swap", bytes("SwapTotal"), bytes("SwapFree")),
    ] {
        let Some(total) = total.filter(|n| *n > 0.0) else {
            continue;
        };
        report[format!("{key}Total")] = json!(total);
        if let Some(free) = free.filter(|n| n.is_finite()) {
            let used = (total - free).max(0.0);
            report[format!("{key}Used")] = json!(used);
            report[format!("{key}Percent")] = json!(percent(used, total));
        }
    }
    if devices.contains_key(default_device) {
        sample.device = default_device.into();
    }
    if let Some(&(rx, tx)) = devices.get(sample.device.as_str()) {
        report["netInterface"] = json!(sample.device);
        (sample.rx, sample.tx) = (rx, tx);
    }
    if let Some(prev) =
        previous.filter(|p| p.at != 0 && (1..=WINDOW_MS).contains(&at.saturating_sub(p.at)))
    {
        let total = sample.total - prev.total;
        let idle = sample.idle - prev.idle;
        if total > 0.0 && idle >= 0.0 {
            report["cpuPercent"] = json!(percent(total - idle, total));
        }
        if !sample.device.is_empty()
            && sample.device == prev.device
            && sample.rx >= prev.rx
            && sample.tx >= prev.tx
        {
            let elapsed = (at - prev.at) as f64;
            report["netRxRate"] = json!(((sample.rx - prev.rx) * 1000.0 / elapsed).round());
            report["netTxRate"] = json!(((sample.tx - prev.tx) * 1000.0 / elapsed).round());
        }
    }
    Some((report, sample))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"__OS__
PRETTY_NAME="Fixture Linux"
__MODEL__
Example CPU
__MEMORY__
MemTotal: 1024 kB
MemAvailable: 256 kB
SwapTotal: 1024 kB
SwapFree: 512 kB
__DISK__
tmpfs 100 20 80 20% /
__CPU__
cpu 2 3 5 90 0 0 0 0
__LOAD__
0.1 0.01 0.05
__ROUTE__
eth0 00000000
__NET__
eth1: 1 0 0 0 0 0 0 0 2
eth0: 100 1 0 0 0 0 0 0 200 2 0 0 0 0 0 0
"#;

    #[test]
    fn incomplete_memory_counters_preserve_other_metrics_without_claiming_full_usage() {
        let report = |memory: &str| {
            let raw = format!("__MEMORY__\n{memory}\n__CPU__\ncpu 5 1 4 90\n__DISK__\ntmpfs 100 0 100 0% /\n__LOAD__\n0 0 0\n__NET__\neth0: 0 0 0 0 0 0 0 0 0\n");
            let (v, _) = parse(&raw, 1000, None).unwrap();
            assert_eq!(v["diskPercent"], 0.0);
            assert_eq!(v["netInterface"], "eth0");
            assert_eq!(v["loadAvg"], json!([0.0, 0.0, 0.0]));
            v
        };
        for free in [
            "",
            "MemFree: 10 kB",
            "Buffers: 10 kB\nCached: 20 kB",
            "MemFree: 10 kB\nCached: 20 kB",
            "MemFree: 1 kB\nBuffers: 2 kB",
            "MemAvailable: n/a",
        ] {
            let v = report(&format!("MemTotal: 100 kB\nSwapTotal: 200 kB\n{free}"));
            for key in ["memPercent", "memUsed", "swapPercent", "swapUsed"] {
                assert!(v.get(key).is_none(), "{key}: {free}");
            }
            assert_eq!(v["memTotal"], 102400.0);
            assert_eq!(v["swapTotal"], 204800.0);
        }
        let v = report("MemAvailable: 50 kB\nSwapTotal: 20 kB\nSwapFree: 0 kB");
        assert!(v.get("memPercent").is_none() && v.get("memTotal").is_none());
        assert_eq!(v["swapPercent"], 100.0);
        let v = report("MemTotal: 100 kB\nMemAvailable: 0 kB\nSwapFree: 10 kB");
        assert_eq!(v["memPercent"], 100.0);
        assert!(v.get("swapTotal").is_none() && v.get("swapUsed").is_none());
        let v = report("MemTotal: 100 kB\nMemAvailable: 100 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB");
        assert_eq!(v["memPercent"], 0.0);
        assert!(v.get("swapTotal").is_none() && v.get("swapPercent").is_none());
        let v=report("MemTotal: 100 kB\nMemFree: 10 kB\nCached: 20 kB\nBuffers: 5 kB\nSwapTotal: 200 kB\nSwapFree: 200 kB");
        assert_eq!(v["memPercent"], 65.0);
        assert_eq!(v["swapPercent"], 0.0);
        assert_eq!(v["swapUsed"], 0.0);
    }

    #[test]
    fn server_status() {
        let (first, prev) = parse(SAMPLE, 1000, None).unwrap();
        assert!(first["cpuPercent"].is_null() && first["netTxRate"].is_null());
        assert_eq!(first["osName"], "Fixture Linux");
        assert_eq!(first["cpuModel"], "Example CPU");
        assert_eq!(first["memPercent"], 75.0);
        assert_eq!(first["swapPercent"], 50.0);
        assert_eq!(first["diskPercent"], 20.0);
        assert_eq!(first["loadAvg"], json!([0.1, 0.01, 0.05]));
        assert_eq!(first["netInterface"], "eth0");
        let raw = SAMPLE
            .replace("2 3 5 90", "2 3 10 95")
            .replace("100 1", "300 1")
            .replace("200 2", "600 2");
        let (second, _) = parse(&raw, 3000, Some(&prev)).unwrap();
        assert_eq!(second["cpuPercent"], 50.0);
        assert_eq!(second["netRxRate"], 100.0);
        assert_eq!(second["netTxRate"], 200.0);
        let (stale, _) = parse(&raw, 12000, Some(&prev)).unwrap();
        assert!(stale["cpuPercent"].is_null() && stale["netTxRate"].is_null());
        assert!(parse(&raw.replace("cpu 2", "cpu NaN"), 3000, Some(&prev)).is_none());
    }
}
