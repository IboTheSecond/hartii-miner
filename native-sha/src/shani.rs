//! Hardware SHA-NI SHA-256 & register-resident midstate SHA-256d scanner
//! (Intel/AMD SHA Extensions: SHA256RNDS2 / SHA256MSG1 / SHA256MSG2).
//!
//! Uses full hardware XMM message-schedule instructions (`_mm_sha256msg1_epu32` +
//! `_mm_sha256msg2_epu32`) and keeps intermediate `H1` digest words directly in XMM
//! registers when feeding Block 2 of double-SHA-256, extracting `H2[7]` in a single
//! `movd` + `bswap` for zero-memory-traffic nonce filtering.

#[cfg(target_arch = "x86_64")]
use std::arch::x86_64::*;
use crate::sha256::{H0, K};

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
#[inline(always)]
unsafe fn load_k4(r: usize) -> __m128i {
    _mm_loadu_si128(K.as_ptr().add(r) as *const __m128i)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn pack_state_abef_cdgh(state: &[u32; 8]) -> (__m128i, __m128i) {
    let raw0 = _mm_loadu_si128(state.as_ptr() as *const __m128i); // [D, C, B, A]
    let raw1 = _mm_loadu_si128(state.as_ptr().add(4) as *const __m128i); // [H, G, F, E]
    let tmp = _mm_shuffle_epi32(raw0, 0xB1); // [C, D, A, B]
    let s1s = _mm_shuffle_epi32(raw1, 0x1B); // [E, F, G, H]
    let abef = _mm_alignr_epi8(tmp, s1s, 8); // [A, B, E, F]
    let cdgh = _mm_blend_epi16(s1s, tmp, 0xF0); // [C, D, G, H]
    (abef, cdgh)
}

#[cfg(target_arch = "x86_64")]
#[inline(always)]
unsafe fn unpack_abef_cdgh(abef: __m128i, cdgh: __m128i) -> (__m128i, __m128i) {
    let tmp2 = _mm_shuffle_epi32(abef, 0x1B); // [F, E, B, A]
    let t1s2 = _mm_shuffle_epi32(cdgh, 0xB1); // [D, C, H, G]
    let abcd = _mm_blend_epi16(tmp2, t1s2, 0xF0); // [D, C, B, A] -> lane0=A..lane3=D
    let efgh = _mm_alignr_epi8(t1s2, tmp2, 8); // [H, G, F, E] -> lane0=E..lane3=H
    (abcd, efgh)
}

/// Execute all 64 SHA-NI rounds given `msg0..msg3` (`[W3..W0]` .. `[W15..W12]`) and `(abef, cdgh)`.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1,ssse3")]
#[inline]
unsafe fn rounds64_shani(
    abef_in: __m128i,
    cdgh_in: __m128i,
    mut msg0: __m128i,
    mut msg1: __m128i,
    mut msg2: __m128i,
    mut msg3: __m128i,
) -> (__m128i, __m128i) {
    let mut t0 = abef_in;
    let mut t1 = cdgh_in;

    macro_rules! rnd4 {
        ($msg:expr, $r:expr) => {{
            let m = _mm_add_epi32($msg, load_k4($r));
            t1 = _mm_sha256rnds2_epu32(t1, t0, m);
            let m2 = _mm_shuffle_epi32(m, 0x0E);
            t0 = _mm_sha256rnds2_epu32(t0, t1, m2);
        }};
    }

    macro_rules! sched_and_rnd4 {
        ($cur:ident, $next:ident, $prev:ident, $r:expr) => {{
            rnd4!($cur, $r);
            $next = _mm_add_epi32($next, _mm_alignr_epi8($cur, $prev, 4));
            $next = _mm_sha256msg2_epu32($next, $cur);
            $prev = _mm_sha256msg1_epu32($prev, $cur);
        }};
    }

    // Rounds 0..15 + initial hardware schedule pipeline
    rnd4!(msg0, 0);
    rnd4!(msg1, 4);
    msg0 = _mm_sha256msg1_epu32(msg0, msg1);

    rnd4!(msg2, 8);
    msg1 = _mm_sha256msg1_epu32(msg1, msg2);

    rnd4!(msg3, 12);
    msg0 = _mm_add_epi32(msg0, _mm_alignr_epi8(msg3, msg2, 4));
    msg0 = _mm_sha256msg2_epu32(msg0, msg3);
    msg2 = _mm_sha256msg1_epu32(msg2, msg3);

    // Rounds 16..51 (full hardware schedule cycle)
    sched_and_rnd4!(msg0, msg1, msg3, 16);
    sched_and_rnd4!(msg1, msg2, msg0, 20);
    sched_and_rnd4!(msg2, msg3, msg1, 24);
    sched_and_rnd4!(msg3, msg0, msg2, 28);

    sched_and_rnd4!(msg0, msg1, msg3, 32);
    sched_and_rnd4!(msg1, msg2, msg0, 36);
    sched_and_rnd4!(msg2, msg3, msg1, 40);
    sched_and_rnd4!(msg3, msg0, msg2, 44);

    sched_and_rnd4!(msg0, msg1, msg3, 48);

    // Rounds 52..63 (tail drain: no message words needed past W[63])
    rnd4!(msg1, 52);
    msg2 = _mm_add_epi32(msg2, _mm_alignr_epi8(msg1, msg0, 4));
    msg2 = _mm_sha256msg2_epu32(msg2, msg1);

    rnd4!(msg2, 56);
    msg3 = _mm_add_epi32(msg3, _mm_alignr_epi8(msg2, msg1, 4));
    msg3 = _mm_sha256msg2_epu32(msg3, msg2);

    rnd4!(msg3, 60);

    (_mm_add_epi32(t0, abef_in), _mm_add_epi32(t1, cdgh_in))
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1,ssse3")]
unsafe fn compress_shani(state: &mut [u32; 8], block: *const u8) {
    let bswap = _mm_set_epi8(12, 13, 14, 15, 8, 9, 10, 11, 4, 5, 6, 7, 0, 1, 2, 3);
    let msg0 = _mm_shuffle_epi8(_mm_loadu_si128(block as *const __m128i), bswap);
    let msg1 = _mm_shuffle_epi8(_mm_loadu_si128(block.add(16) as *const __m128i), bswap);
    let msg2 = _mm_shuffle_epi8(_mm_loadu_si128(block.add(32) as *const __m128i), bswap);
    let msg3 = _mm_shuffle_epi8(_mm_loadu_si128(block.add(48) as *const __m128i), bswap);

    let (abef_in, cdgh_in) = pack_state_abef_cdgh(state);
    let (abef_out, cdgh_out) = rounds64_shani(abef_in, cdgh_in, msg0, msg1, msg2, msg3);
    let (abcd, efgh) = unpack_abef_cdgh(abef_out, cdgh_out);

    _mm_storeu_si128(state.as_mut_ptr() as *mut __m128i, abcd);
    _mm_storeu_si128(state.as_mut_ptr().add(4) as *mut __m128i, efgh);
}

/// Register-resident SHA-NI midstate double-SHA-256 scanner over `[start_nonce .. start_nonce + count)`.
/// Returns every `(nonce, raw_sha256d_digest)` whose byte-reversed top 32 bits are `<= top32_max`.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "sha,sse4.1,ssse3")]
pub unsafe fn scan_midstate_shani(
    midstate: &[u32; 8],
    tail12: &[u8; 12],
    start_nonce: u32,
    count: u32,
    top32_max: u32,
) -> Vec<(u32, [u8; 32])> {
    let mut hits = Vec::new();
    let (mid_abef, mid_cdgh) = pack_state_abef_cdgh(midstate);
    let (h0_abef, h0_cdgh) = pack_state_abef_cdgh(&H0);

    let w0 = u32::from_be_bytes([tail12[0], tail12[1], tail12[2], tail12[3]]) as i32;
    let w1 = u32::from_be_bytes([tail12[4], tail12[5], tail12[6], tail12[7]]) as i32;
    let w2 = u32::from_be_bytes([tail12[8], tail12[9], tail12[10], tail12[11]]) as i32;

    // Constant padding vectors for Block 1 (80-byte header -> 640 bits) and Block 2 (32-byte H1 -> 256 bits)
    let b1_msg0_base = _mm_set_epi32(0, w2, w1, w0);
    let b1_msg1 = _mm_set_epi32(0, 0, 0, 0x8000_0000u32 as i32);
    let zero = _mm_setzero_si128();
    let b1_msg3 = _mm_set_epi32(640, 0, 0, 0);

    let b2_msg2 = _mm_set_epi32(0, 0, 0, 0x8000_0000u32 as i32);
    let b2_msg3 = _mm_set_epi32(256, 0, 0, 0);

    for i in 0..count {
        let nonce = start_nonce.wrapping_add(i);
        // Header stores nonce little-endian at bytes 76..80; SHA-256 reads big-endian u32 word W[3].
        let w3 = nonce.swap_bytes() as i32;
        let b1_msg0 = _mm_insert_epi32(b1_msg0_base, w3, 3);

        // Inner SHA-256 tail compression -> unpack directly into Block 2 message registers msg0/msg1
        let (h1_abef, h1_cdgh) = rounds64_shani(mid_abef, mid_cdgh, b1_msg0, b1_msg1, zero, b1_msg3);
        let (b2_msg0, b2_msg1) = unpack_abef_cdgh(h1_abef, h1_cdgh);

        // Outer SHA-256 compression on 32-byte H1
        let (h2_abef, h2_cdgh) = rounds64_shani(h0_abef, h0_cdgh, b2_msg0, b2_msg1, b2_msg2, b2_msg3);

        // Lane 0 of h2_cdgh is H2[7]; byte-swapped H2[7] is the top 32 bits of the display hash.
        let h2_7 = _mm_cvtsi128_si32(h2_cdgh) as u32;
        if h2_7.swap_bytes() <= top32_max {
            let (abcd, efgh) = unpack_abef_cdgh(h2_abef, h2_cdgh);
            let mut words = [0u32; 8];
            _mm_storeu_si128(words.as_mut_ptr() as *mut __m128i, abcd);
            _mm_storeu_si128(words.as_mut_ptr().add(4) as *mut __m128i, efgh);
            let mut out = [0u8; 32];
            for (k, w) in words.iter().enumerate() {
                out[4 * k..4 * k + 4].copy_from_slice(&w.to_be_bytes());
            }
            hits.push((nonce, out));
        }
    }
    hits
}

#[cfg(not(target_arch = "x86_64"))]
pub unsafe fn scan_midstate_shani(
    midstate: &[u32; 8],
    tail12: &[u8; 12],
    start_nonce: u32,
    count: u32,
    top32_max: u32,
) -> Vec<(u32, [u8; 32])> {
    crate::midstate::scan_midstate_scalar(midstate, tail12, start_nonce, count, top32_max)
}

/// SHA-256 via SHA-NI (caller must have checked `supported()`).
#[cfg(target_arch = "x86_64")]
pub unsafe fn sha256_shani(data: &[u8]) -> [u8; 32] {
    let mut state = H0;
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
