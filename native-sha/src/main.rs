use hartii_sha::*;
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};

#[derive(Clone)]
struct WorkerJob {
    epoch: u64,
    job_key: String,
    job: Sha256dJob,
    target_be: [u8; 32],
    top32_max: u32,
    start: u64,
    end: u64,
}

/// Minimal zero-dependency JSON string/u64 field extractor for trusted worker IPC lines.
fn json_str<'a>(line: &'a str, key: &str) -> Option<&'a str> {
    let pat = format!("\"{}\"", key);
    let idx = line.find(&pat)?;
    let rest = line[idx + pat.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

fn json_u64(line: &str, key: &str) -> Option<u64> {
    let pat = format!("\"{}\"", key);
    let idx = line.find(&pat)?;
    let rest = line[idx + pat.len()..].trim_start();
    let rest = rest.strip_prefix(':')?.trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}

fn run_worker() {
    let state: Arc<(Mutex<Option<WorkerJob>>, Condvar)> = Arc::new((Mutex::new(None), Condvar::new()));
    let epoch = Arc::new(AtomicU64::new(0));
    let closed = Arc::new(AtomicBool::new(false));

    let state_reader = Arc::clone(&state);
    let epoch_reader = Arc::clone(&epoch);
    let closed_reader = Arc::clone(&closed);

    std::thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let msg_type = json_str(trimmed, "type").unwrap_or("");
            if msg_type == "stop" {
                epoch_reader.fetch_add(1, Ordering::SeqCst);
                let (lock, cvar) = &*state_reader;
                *lock.lock().unwrap() = None;
                cvar.notify_all();
            } else if msg_type == "job" {
                let Some(job_key) = json_str(trimmed, "jobKey") else { continue };
                let Some(hdr_hex) = json_str(trimmed, "header") else { continue };
                let Some(tgt_hex) = json_str(trimmed, "target") else { continue };
                let Some(start) = json_u64(trimmed, "start") else { continue };
                let Some(end) = json_u64(trimmed, "end") else { continue };
                let Some(hdr) = try_unhex(hdr_hex) else { continue };
                if hdr.len() != 80 || end <= start {
                    continue;
                }
                let Some(target_be) = parse_target_be32(tgt_hex) else { continue };
                let top32_max = u32::from_be_bytes([target_be[0], target_be[1], target_be[2], target_be[3]]);
                let ep = epoch_reader.fetch_add(1, Ordering::SeqCst) + 1;
                let wj = WorkerJob {
                    epoch: ep,
                    job_key: job_key.to_string(),
                    job: Sha256dJob::from_header80(&hdr),
                    target_be,
                    top32_max,
                    start,
                    end: end.min(0x1_0000_0000),
                };
                let (lock, cvar) = &*state_reader;
                *lock.lock().unwrap() = Some(wj);
                cvar.notify_all();
            }
        }
        closed_reader.store(true, Ordering::SeqCst);
        epoch_reader.fetch_add(1, Ordering::SeqCst);
        state_reader.1.notify_all();
    });

    let stdout = io::stdout();
    let mut out = io::BufWriter::new(stdout.lock());
    let _ = writeln!(out, "{{\"type\":\"ready\",\"tier\":\"{}\",\"version\":\"{}\"}}", active_tier(), env!("CARGO_PKG_VERSION"));
    let _ = out.flush();

    let batch_size: u64 = if has_shani() { 262_144 } else if has_avx2() { 131_072 } else { 65_536 };

    loop {
        if closed.load(Ordering::SeqCst) {
            break;
        }
        let active = {
            let (lock, cvar) = &*state;
            let mut guard = lock.lock().unwrap();
            while guard.is_none() && !closed.load(Ordering::SeqCst) {
                guard = cvar.wait(guard).unwrap();
            }
            if closed.load(Ordering::SeqCst) {
                break;
            }
            guard.clone()
        };
        let Some(wj) = active else { continue };

        let mut cursor = wj.start;
        let mut preempted = false;
        while cursor < wj.end {
            if epoch.load(Ordering::Relaxed) != wj.epoch || closed.load(Ordering::Relaxed) {
                preempted = true;
                break;
            }
            let chunk = (wj.end - cursor).min(batch_size) as u32;
            let candidates = wj.job.scan_range(cursor as u32, chunk, wj.top32_max);
            for (nonce, raw) in candidates {
                let mut disp = raw;
                disp.reverse();
                if be256_le(&disp, &wj.target_be) {
                    let _ = writeln!(
                        out,
                        "{{\"type\":\"share\",\"jobKey\":\"{}\",\"nonce\":{},\"hash\":\"{}\"}}",
                        wj.job_key,
                        nonce,
                        hex(&disp)
                    );
                }
            }
            let _ = writeln!(out, "{{\"type\":\"hashes\",\"count\":{}}}", chunk);
            let _ = out.flush();
            cursor += chunk as u64;
        }

        if !preempted && epoch.load(Ordering::SeqCst) == wj.epoch {
            {
                let (lock, _) = &*state;
                let mut guard = lock.lock().unwrap();
                if guard.as_ref().map(|g| g.epoch) == Some(wj.epoch) {
                    *guard = None;
                }
            }
            let _ = writeln!(out, "{{\"type\":\"exhausted\",\"jobKey\":\"{}\"}}", wj.job_key);
            let _ = out.flush();
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("help");

    match cmd {
        "info" => {
            if args.iter().any(|a| a == "--json") {
                println!(
                    "{{\"version\":\"{}\",\"tier\":\"{}\",\"shani\":{},\"avx2\":{}}}",
                    env!("CARGO_PKG_VERSION"),
                    active_tier(),
                    has_shani(),
                    has_avx2()
                );
            } else {
                println!("hartii-sha {}", env!("CARGO_PKG_VERSION"));
                println!("active tier: {}", active_tier());
                println!("sha-ni: {}", if has_shani() { "yes" } else { "no" });
                println!("avx2-8way: {}", if has_avx2() { "yes" } else { "no" });
            }
        }
        "worker" => run_worker(),
        "test" => {
            let checks = [
                ("", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"),
                ("abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"),
            ];
            let mut fails = 0;
            for (input, want) in checks {
                let got = hex(&sha256(input.as_bytes()));
                let ok = got == want;
                println!("{} sha256({:?})", if ok { "PASS" } else { "FAIL" }, input);
                if !ok {
                    fails += 1;
                }
            }
            let header = unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
            let job = Sha256dJob::from_header80(&header);
            let real_nonce = u32::from_le_bytes([header[76], header[77], header[78], header[79]]);
            let hits = job.scan_range(real_nonce - 5, 16, 0);
            let mut ok = hits.len() == 1 && hits[0].0 == real_nonce;
            if ok {
                let mut disp = hits[0].1;
                disp.reverse();
                ok = hex(&disp) == "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87";
            }
            println!(
                "{} bitcoin block 119995 (midstate {} scanner)",
                if ok { "PASS" } else { "FAIL" },
                active_tier()
            );
            if !ok {
                fails += 1;
            }
            println!("{}", if fails == 0 { "all vectors pass" } else { "FAILED" });
            std::process::exit(if fails == 0 { 0 } else { 1 });
        }
        "bench" => {
            let secs: f64 = args
                .iter()
                .position(|a| a == "--seconds")
                .and_then(|i| args.get(i + 1))
                .and_then(|v| v.parse().ok())
                .unwrap_or(2.0);
            let header = unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
            let job = Sha256dJob::from_header80(&header);
            let t = std::time::Instant::now();
            let mut total: u64 = 0;
            let mut nonce: u32 = 0;
            let mut hits_total: usize = 0;
            let step: u32 = 262_144;
            while t.elapsed().as_secs_f64() < secs {
                let h = job.scan_range(nonce, step, 0);
                hits_total += h.len();
                nonce = nonce.wrapping_add(step);
                total += step as u64;
            }
            let elapsed = t.elapsed().as_secs_f64();
            let hs = total as f64 / elapsed;
            println!(
                "midstate sha256d ({}): {:.2} MH/s ({} hashes in {:.2}s, hits={})",
                active_tier(),
                hs / 1e6,
                total,
                elapsed,
                hits_total
            );
        }
        _ => {
            println!(
                "hartii-sha {} (pure-Rust hardware SHA-NI + 8-way AVX2 midstate SHA-256d engine)",
                env!("CARGO_PKG_VERSION")
            );
            println!("  hartii-sha info [--json]");
            println!("  hartii-sha test");
            println!("  hartii-sha bench [--seconds N]");
            println!("  hartii-sha worker");
        }
    }
}
