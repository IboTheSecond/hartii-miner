//! hartii-sha: pure-Rust hardware SHA-NI + 8-way AVX2 SIMD midstate SHA-256d engine.
//!
//! - Scalar SHA-256 reference (verified against Bitcoin block #119995 and NIST vectors)
//! - Hardware SHA-NI path (Intel/AMD `sha` feature: SHA256RNDS2/SHA256MSG1/SHA256MSG2 +
//!   register-resident Block-1 -> Block-2 midstate scanner)
//! - 8-way AVX2 vertical SIMD `u32x8` midstate scanner for pre-SHA-NI x86-64 CPUs
//! - Persistent JSON-lines `worker` mode for `hartii-miner` (`src/sha256d-worker.mjs`)

pub mod avx2;
pub mod midstate;
pub mod sha256;
pub mod shani;

pub use midstate::{Job, Sha256dJob};

/// True when the CPU has SHA-NI + SSE4.1 + SSSE3 (all required by the hardware SHA path).
pub fn has_shani() -> bool {
    shani::supported()
}

/// True when the CPU supports 256-bit AVX2 integer SIMD (8-way vertical midstate path).
pub fn has_avx2() -> bool {
    avx2::supported()
}

/// Human-readable active engine tier selected at runtime.
pub fn active_tier() -> &'static str {
    if has_shani() {
        "sha-ni"
    } else if has_avx2() {
        "avx2-8way"
    } else {
        "scalar"
    }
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

/// Compare two big-endian 32-byte unsigned integers (`a <= b`).
#[inline]
pub fn be256_le(a: &[u8; 32], b: &[u8; 32]) -> bool {
    for i in 0..32 {
        if a[i] < b[i] {
            return true;
        }
        if a[i] > b[i] {
            return false;
        }
    }
    true
}

/// Parse a `0x`-prefixed (or bare) hex target string into a big-endian 32-byte threshold.
pub fn parse_target_be32(s: &str) -> Option<[u8; 32]> {
    let clean = s.trim().strip_prefix("0x").or_else(|| s.trim().strip_prefix("0X")).unwrap_or(s.trim());
    if clean.is_empty() || clean.len() > 64 || !clean.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let padded = format!("{:0>64}", clean);
    let bytes = try_unhex(&padded)?;
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    Some(out)
}

pub fn hex(b: &[u8]) -> String {
    const LUT: &[u8; 16] = b"0123456789abcdef";
    let mut out = Vec::with_capacity(b.len() * 2);
    for &x in b {
        out.push(LUT[(x >> 4) as usize]);
        out.push(LUT[(x & 0x0f) as usize]);
    }
    unsafe { String::from_utf8_unchecked(out) }
}

pub fn try_unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let hi = (bytes[i] as char).to_digit(16)? as u8;
        let lo = (bytes[i + 1] as char).to_digit(16)? as u8;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

pub fn unhex(s: &str) -> Vec<u8> {
    try_unhex(s).expect("valid even-length hex string")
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
        let header = unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
        assert_eq!(header.len(), 80);
        let h = sha256d(&header);
        let mut disp = h;
        disp.reverse();
        assert_eq!(
            hex(&disp),
            "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87"
        );
    }

    #[test]
    fn all_three_midstate_scanners_match_bit_for_bit() {
        let header = unhex("0100000065f6824da5fea0126185fa7e21ee3844f6aeb337c2844bfea00c00000000000015c07558b59f34d5d20728b7913378ba2eb2402d0c99b5c7c95fcc8018e6e0726ea6b44dacb5001b11a5f248");
        let job = Sha256dJob::from_header80(&header);
        let mut tail12 = [0u8; 12];
        tail12.copy_from_slice(&header[64..76]);

        // Bitcoin block #119995 winning nonce: bytes 76..80 = 11a5f248 LE -> 0x48f2a511
        let real_nonce = u32::from_le_bytes([header[76], header[77], header[78], header[79]]);
        assert_eq!(real_nonce, 0x48f2a511);

        let start = real_nonce - 19;
        let count = 67; // intentionally non-multiple of 8 to test AVX2 tail remainder too

        // 1. All nonces (top32_max = u32::MAX) must match across scalar, AVX2 8-way, and SHA-NI
        let scalar_all = midstate::scan_midstate_scalar(&job.midstate, &tail12, start, count, u32::MAX);
        assert_eq!(scalar_all.len(), count as usize);

        if avx2::supported() {
            let avx2_all = unsafe { avx2::scan_midstate_avx2(&job.midstate, &tail12, start, count, u32::MAX) };
            assert_eq!(avx2_all, scalar_all, "AVX2 8-way scanner diverged from scalar");
        }
        if shani::supported() {
            let shani_all = unsafe { shani::scan_midstate_shani(&job.midstate, &tail12, start, count, u32::MAX) };
            assert_eq!(shani_all, scalar_all, "SHA-NI register scanner diverged from scalar");
        }

        // 2. Tight difficulty filter (top32_max = 0) must isolate the real Bitcoin block #119995 nonce
        let hits = job.scan_range(start, count, 0);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].0, real_nonce);
        let mut disp = hits[0].1;
        disp.reverse();
        assert_eq!(
            hex(&disp),
            "0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87"
        );
    }

    #[test]
    fn target_parsing_and_256bit_comparison() {
        let tgt = parse_target_be32("0x00000000ffff0000000000000000000000000000000000000000000000000000").unwrap();
        let hit = unhex("0000000000004e0ffc9f70faefd335c610b51518e72379a57fe08873ee653d87");
        let mut hit32 = [0u8; 32];
        hit32.copy_from_slice(&hit);
        assert!(be256_le(&hit32, &tgt));
        let miss = [0xffu8; 32];
        assert!(!be256_le(&miss, &tgt));
    }
}
