use hartii_sha::*;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(|s| s.as_str()).unwrap_or("help");

    match cmd {
        "info" => {
            println!("hartii-sha {}", env!("CARGO_PKG_VERSION"));
            println!("sha-ni: {}", if has_shani() { "yes (hardware path active)" } else { "no (scalar path active)" });
        }
        "test" => {
            // Official NIST vectors + real Bitcoin block header through BOTH paths.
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
            let job = Sha256dJob::new(&header[..64], &header[64..]);
            let mut disp = job.hash();
            disp.reverse();
            let ok = hex(&disp) == "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87";
            println!("{} bitcoin block 119995 (midstate path)", if ok { "PASS" } else { "FAIL" });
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
                .unwrap_or(4.0);
            let header = unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
            let job = Sha256dJob::new(&header[..64], &header[64..]);
            let t = std::time::Instant::now();
            let mut nonce: u32 = 0;
            let mut acc = [0u8; 32];
            while t.elapsed().as_secs_f64() < secs {
                for _ in 0..10_000 {
                    acc = job.hash_nonce(12, nonce);
                    nonce = nonce.wrapping_add(1);
                }
            }
            let hs = nonce as f64 / t.elapsed().as_secs_f64();
            println!(
                "midstate sha256d: {:.2} MH/s ({} hashes in {:.1}s, sha-ni={}, sink {:02x})",
                hs / 1e6,
                nonce,
                t.elapsed().as_secs_f64(),
                has_shani(),
                acc[0]
            );
        }
        _ => {
            println!("hartii-sha {} (pure-Rust hardware SHA-NI + midstate SHA-256d engine)", env!("CARGO_PKG_VERSION"));
            println!("  hartii-sha info");
            println!("  hartii-sha test");
            println!("  hartii-sha bench [--seconds N]");
        }
    }
}
