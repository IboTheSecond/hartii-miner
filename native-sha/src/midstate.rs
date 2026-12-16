//! Per-job midstate specialization: for an 80-byte block header, the first 64 bytes never change
//! across nonces. We compress them ONCE per job and reuse the midstate for every hash — the
//! classic mining fast path. Runtime dispatch (`SHA-NI` -> `AVX2 8-way` -> `Scalar`) selects the
//! fastest engine supported by the host CPU with zero configuration.

/// A mining job: midstate of the first 64 header bytes + the mutable 16-byte tail.
#[derive(Clone)]
pub struct Sha256dJob {
    pub midstate: [u32; 8],
    pub tail: [u8; 16],
}

/// Alias kept for ergonomic imports.
pub type Job = Sha256dJob;

impl Sha256dJob {
    pub fn new(first64: &[u8], tail16: &[u8]) -> Sha256dJob {
        assert_eq!(first64.len(), 64, "midstate prefix must be exactly 64 bytes");
        assert_eq!(tail16.len(), 16, "header tail must be exactly 16 bytes");
        let mut midstate = crate::sha256::H0;
        let mut b = [0u8; 64];
        b.copy_from_slice(first64);
        unsafe {
            if crate::shani::supported() {
                crate::shani::compress_block(&mut midstate, &b);
            } else {
                crate::sha256::compress(&mut midstate, &b);
            }
        }
        let mut tail = [0u8; 16];
        tail.copy_from_slice(tail16);
        Sha256dJob { midstate, tail }
    }

    pub fn from_header80(header: &[u8]) -> Sha256dJob {
        assert_eq!(header.len(), 80, "block header must be 80 bytes");
        Sha256dJob::new(&header[..64], &header[64..80])
    }

    /// Full double SHA-256 of midstate(first64) + `tail` (16 bytes, padding applied).
    pub fn hash_with_tail(&self, tail: &[u8]) -> [u8; 32] {
        assert_eq!(tail.len(), 16);
        let mut st = self.midstate;
        let mut b = [0u8; 64];
        b[..16].copy_from_slice(tail);
        b[16] = 0x80;
        b[56..64].copy_from_slice(&640u64.to_be_bytes());
        unsafe {
            if crate::shani::supported() {
                crate::shani::compress_block(&mut st, &b);
            } else {
                crate::sha256::compress(&mut st, &b);
            }
        }
        let mut h1 = [0u8; 32];
        for (i, w) in st.iter().enumerate() {
            h1[4 * i..4 * i + 4].copy_from_slice(&w.to_be_bytes());
        }
        crate::sha256(&h1)
    }

    /// Hash the job's own tail as-is.
    pub fn hash(&self) -> [u8; 32] {
        self.hash_with_tail(&self.tail)
    }

    /// Hash with a nonce written little-endian at `off` inside the tail.
    pub fn hash_nonce(&self, off: usize, nonce: u32) -> [u8; 32] {
        assert!(off + 4 <= 16);
        let mut t = self.tail;
        t[off..off + 4].copy_from_slice(&nonce.to_le_bytes());
        self.hash_with_tail(&t)
    }

    /// Scan `[start_nonce .. start_nonce + count)` using the fastest runtime-detected SIMD engine
    /// (`SHA-NI` register-resident -> `AVX2` 8-way vertical SIMD -> `Scalar`), returning all
    /// `(nonce, raw_sha256d_digest)` pairs whose byte-reversed top 32 bits are `<= top32_max`.
    pub fn scan_range(&self, start_nonce: u32, count: u32, top32_max: u32) -> Vec<(u32, [u8; 32])> {
        let mut tail12 = [0u8; 12];
        tail12.copy_from_slice(&self.tail[..12]);
        if crate::shani::supported() {
            unsafe { crate::shani::scan_midstate_shani(&self.midstate, &tail12, start_nonce, count, top32_max) }
        } else if crate::avx2::supported() {
            unsafe { crate::avx2::scan_midstate_avx2(&self.midstate, &tail12, start_nonce, count, top32_max) }
        } else {
            scan_midstate_scalar(&self.midstate, &tail12, start_nonce, count, top32_max)
        }
    }
}

/// Scalar reference midstate double-SHA-256 range scanner.
pub fn scan_midstate_scalar(
    midstate: &[u32; 8],
    tail12: &[u8; 12],
    start_nonce: u32,
    count: u32,
    top32_max: u32,
) -> Vec<(u32, [u8; 32])> {
    let mut hits = Vec::new();
    let mut b1 = [0u8; 64];
    b1[..12].copy_from_slice(tail12);
    b1[16] = 0x80;
    b1[56..64].copy_from_slice(&640u64.to_be_bytes());

    let mut b2 = [0u8; 64];
    b2[32] = 0x80;
    b2[56..64].copy_from_slice(&256u64.to_be_bytes());

    for i in 0..count {
        let nonce = start_nonce.wrapping_add(i);
        b1[12..16].copy_from_slice(&nonce.to_le_bytes());

        let mut st1 = *midstate;
        crate::sha256::compress(&mut st1, &b1);
        for (k, w) in st1.iter().enumerate() {
            b2[4 * k..4 * k + 4].copy_from_slice(&w.to_be_bytes());
        }

        let mut st2 = crate::sha256::H0;
        crate::sha256::compress(&mut st2, &b2);

        if st2[7].swap_bytes() <= top32_max {
            let mut out = [0u8; 32];
            for (k, w) in st2.iter().enumerate() {
                out[4 * k..4 * k + 4].copy_from_slice(&w.to_be_bytes());
            }
            hits.push((nonce, out));
        }
    }
    hits
}
