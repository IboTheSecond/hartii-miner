//! Per-job midstate specialization: for an 80-byte block header, the first 64 bytes never change
//! across nonces. We compress them ONCE per job and reuse the midstate for every hash — the
//! classic mining fast path. Runtime dispatch (SHA-NI vs scalar) = the self-specializing layer.

/// A mining job: midstate of the first 64 header bytes + the mutable 16-byte tail.
#[derive(Clone)]
pub struct Sha256dJob {
    midstate: [u32; 8],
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

    /// Full double SHA-256 of midstate(first64) + `tail` (16 bytes, padding applied).
    pub fn hash_with_tail(&self, tail: &[u8]) -> [u8; 32] {
        assert_eq!(tail.len(), 16);
        let mut st = self.midstate;
        // Second block: 16 tail bytes + 0x80 + 23 zero bytes + 8-byte bit length (640).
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
}
