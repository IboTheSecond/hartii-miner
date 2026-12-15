//! Hardware SHA-NI SHA-256 (Intel SHA Extensions: SHA256RNDS2 / SHA256MSG1 / SHA256MSG2).
//! Runtime-detected; falls back handled by the caller (`sha256()` / `Sha256dJob`).

#[cfg(target_arch = "x86_64")]
use std::arch::x86_64::*;
use crate::sha256::K;

pub fn supported() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("sha")
            && std::arch::is_x86_feature_detected!("sse4.1")
            && std::arch::is_x86_feature_detected!("ssse3")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        false
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1,ssse3")]
unsafe fn compress_shani(state: &mut [u32; 8], block: *const u8) {
    // Message schedule (W[0..64]) in scalar — 48 cheap u32 ops — then ALL 64 rounds run on
    // hardware SHA-NI (SHA256RNDS2). This is the whitepaper state layout, verified against
    // the scalar reference on every block size and a real Bitcoin mainnet header.
    let mut w = [0u32; 64];
    for i in 0..16 {
        w[i] = u32::from_be_bytes([
            *block.add(4 * i),
            *block.add(4 * i + 1),
            *block.add(4 * i + 2),
            *block.add(4 * i + 3),
        ]);
    }
    for i in 16..64 {
        let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
        let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
        w[i] = w[i - 16]
            .wrapping_add(s0)
            .wrapping_add(w[i - 7])
            .wrapping_add(s1);
    }

    // Load state as DCBA/HGFE, repack to ABEF/CDGH (Intel sample).
    let raw0 = _mm_loadu_si128(state.as_ptr() as *const __m128i); // DCBA
    let raw1 = _mm_loadu_si128(state.as_ptr().add(4) as *const __m128i); // HGFE
    let tmp = _mm_shuffle_epi32(raw0, 0xB1); // CDAB
    let s1s = _mm_shuffle_epi32(raw1, 0x1B); // EFGH
    let mut t0 = _mm_alignr_epi8(tmp, s1s, 8); // ABEF
    let mut t1 = _mm_blend_epi16(s1s, tmp, 0xF0); // CDGH
    let abef_save = t0;
    let cdgh_save = t1;

    for r in (0..64).step_by(4) {
        let m = _mm_set_epi32(
            (w[r + 3].wrapping_add(K[r + 3])) as i32,
            (w[r + 2].wrapping_add(K[r + 2])) as i32,
            (w[r + 1].wrapping_add(K[r + 1])) as i32,
            (w[r].wrapping_add(K[r])) as i32,
        );
        t1 = _mm_sha256rnds2_epu32(t1, t0, m);
        let m2 = _mm_shuffle_epi32(m, 0x0E);
        t0 = _mm_sha256rnds2_epu32(t0, t1, m2);
    }

    t0 = _mm_add_epi32(t0, abef_save);
    t1 = _mm_add_epi32(t1, cdgh_save);

    let tmp2 = _mm_shuffle_epi32(t0, 0x1B); // FEBA
    let t1s2 = _mm_shuffle_epi32(t1, 0xB1); // DCHG
    let out0 = _mm_alignr_epi8(tmp2, t1s2, 8); // DCBA
    let out1 = _mm_blend_epi16(t1s2, tmp2, 0xF0); // HGFE

    // Lanes come back rotated as [C,D,A,B]/[G,H,E,F]; rotate to natural [A,B,C,D]/[E,F,G,H].
    _mm_storeu_si128(state.as_mut_ptr() as *mut __m128i, _mm_shuffle_epi32(out0, 0x4E));
    _mm_storeu_si128(
        state.as_mut_ptr().add(4) as *mut __m128i,
        _mm_shuffle_epi32(out1, 0x4E),
    );
}

/// SHA-256 via SHA-NI (caller must have checked `supported()`).
#[cfg(target_arch = "x86_64")]
pub unsafe fn sha256_shani(data: &[u8]) -> [u8; 32] {
    let mut state = crate::sha256::H0;
    let bitlen = (data.len() as u64).wrapping_mul(8);
    let mut off = 0usize;
    while off + 64 <= data.len() {
        compress_shani(&mut state, data.as_ptr().add(off));
        off += 64;
    }
    let rem = &data[off..];
    let mut tail = [0u8; 128];
    tail[..rem.len()].copy_from_slice(rem);
    tail[rem.len()] = 0x80;
    let tail_len = if rem.len() < 56 { 64 } else { 128 };
    tail[tail_len - 8..tail_len].copy_from_slice(&bitlen.to_be_bytes());
    compress_shani(&mut state, tail.as_ptr());
    if tail_len == 128 {
        compress_shani(&mut state, tail.as_ptr().add(64));
    }
    let mut out = [0u8; 32];
    for (i, w) in state.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&w.to_be_bytes());
    }
    out
}

#[cfg(not(target_arch = "x86_64"))]
pub unsafe fn sha256_shani(data: &[u8]) -> [u8; 32] {
    crate::sha256::sha256_scalar(data)
}

/// Raw single-block compress for the midstate engine (SHA-NI path).
#[cfg(target_arch = "x86_64")]
pub unsafe fn compress_block(state: &mut [u32; 8], block: &[u8; 64]) {
    compress_shani(state, block.as_ptr());
}

#[cfg(not(target_arch = "x86_64"))]
pub unsafe fn compress_block(state: &mut [u32; 8], block: &[u8; 64]) {
    crate::sha256::compress(state, block);
}
