//! hartii-sha: pure-Rust hardware SHA-NI + runtime-specialized midstate SHA-256d engine.
//!
//! - Scalar SHA-256 reference (verified against Bitcoin block #119995 and NIST vectors)
//! - Hardware SHA-NI path (Intel/AMD `sha` feature: SHA256RNDS2/SHA256MSG1/SHA256MSG2)
//! - Midstate specialization: per-job first-64-byte state is precomputed once and reused
//!   for every nonce, the classic mining fast path. Runtime dispatch = "self-specializing":
//!   the engine picks the fastest path the CPU supports (SHA-NI -> scalar) with zero config.

pub mod sha256;
pub mod shani;
pub mod midstate;

pub use midstate::{Job, Sha256dJob};

/// True when the CPU has SHA-NI + SSE4.1 + SSSE3 (all required by the fast path).
pub fn has_shani() -> bool {
    shani::supported()
}

/// SHA-256 of `data` using the fastest available path.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    if shani::supported() {
        unsafe { shani::sha256_shani(data) }
    } else {
        sha256::sha256_scalar(data)
    }
}

/// SHA-256d (double SHA-256) of `data`.
pub fn sha256d(data: &[u8]) -> [u8; 32] {
    let h1 = sha256(data);
    sha256(&h1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nist_vectors() {
        assert_eq!(
            hex(&sha256(b"")),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(&sha256(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            hex(&sha256(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn shani_matches_scalar_bit_for_bit() {
        if !shani::supported() {
            return;
        }
        for len in [0usize, 1, 3, 55, 56, 63, 64, 65, 80, 119, 120, 127, 128, 129, 1024, 8192] {
            let data: Vec<u8> = (0..len).map(|i| (i as u8).wrapping_mul(37).wrapping_add(11)).collect();
            assert_eq!(
                unsafe { shani::sha256_shani(&data) },
                sha256::sha256_scalar(&data),
                "mismatch at len {}",
                len
            );
        }
    }

    #[test]
    fn real_bitcoin_block_119995_header() {
        let header = crate::unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
        assert_eq!(header.len(), 80);
        let h = sha256d(&header);
        // Display order = byte-reversed digest.
        let mut disp = h;
        disp.reverse();
        assert_eq!(
            hex(&disp),
            "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87"
        );
    }

    #[test]
    fn midstate_job_matches_direct_hashing() {
        let header = crate::unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
        let job = Sha256dJob::new(&header[..64], &header[64..]);
        // nonce is the last 4 bytes of the real header: re-derive the real block hash through the job path.
        let h = job.hash_with_tail(&header[64..]);
        let mut disp = h;
        disp.reverse();
        assert_eq!(
            hex(&disp),
            "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87"
        );
        // And it must equal the direct double-hash for arbitrary nonces.
        let direct = sha256d(&header);
        assert_eq!(h, direct);
        for nonce in [0u32, 1, 0xdeadbeef, 0xfffff248] {
            let mut hdr = header.clone();
            hdr[76..80].copy_from_slice(&nonce.to_le_bytes());
            let mut tail = hdr[64..].to_vec();
            let j = Sha256dJob::new(&hdr[..64], &tail);
            assert_eq!(j.hash_with_tail(&tail), sha256d(&hdr), "nonce {}", nonce);
            tail.clear();
        }
    }
}

pub fn hex(b: &[u8]) -> String {
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push_str(&format!("{:02x}", x));
    }
    s
}

pub fn unhex(s: &str) -> Vec<u8> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
        .collect()
}

mod job_marker {
    // re-export guard so lib.rs `pub use midstate::{Job, Sha256dJob}` stays valid
    #[allow(dead_code)]
    pub type _Alias = crate::midstate::Sha256dJob;
}
