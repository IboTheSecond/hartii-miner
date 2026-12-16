//! 8-way vertical SIMD AVX2 (`__m256i` `u32x8`) midstate double-SHA-256 scanner.
//!
//! Hashes 8 consecutive nonces (`nonce + 0 .. nonce + 7`) per instruction in 256-bit YMM
//! registers on x86-64 CPUs with AVX2 (e.g., Intel Haswell/Broadwell/Skylake/Xeon) when
//! SHA-NI is unavailable, and serves as an independent cross-check engine in tests.

#[cfg(target_arch = "x86_64")]
use std::arch::x86_64::*;
use crate::sha256::{H0, K};

pub fn supported() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("avx2")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        false
    }
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[inline]
unsafe fn rotr32_x8<const N: i32>(v: __m256i) -> __m256i {
    let shl = 32 - N;
    // Use immediate shifts when const-evaluatable; _mm256_srli_epi32 takes const IMM8,
    // while _mm256_sll_epi32 / match handles (32 - N) cleanly in stable Rust without generic_const_exprs.
    let right = _mm256_srli_epi32::<N>(v);
    let left = match shl {
        25 => _mm256_slli_epi32::<25>(v),
        14 => _mm256_slli_epi32::<14>(v),
        15 => _mm256_slli_epi32::<15>(v),
        13 => _mm256_slli_epi32::<13>(v),
        26 => _mm256_slli_epi32::<26>(v),
        21 => _mm256_slli_epi32::<21>(v),
        7 => _mm256_slli_epi32::<7>(v),
        30 => _mm256_slli_epi32::<30>(v),
        19 => _mm256_slli_epi32::<19>(v),
        10 => _mm256_slli_epi32::<10>(v),
        _ => _mm256_sll_epi32(v, _mm_cvtsi32_si128(shl)),
    };
    _mm256_or_si256(right, left)
}

#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
#[inline]
unsafe fn compress_8way(state: &[__m256i; 8], w: &mut [__m256i; 64]) -> [__m256i; 8] {
    for i in 16..64 {
        let w15 = w[i - 15];
        let s0 = _mm256_xor_si256(
            _mm256_xor_si256(rotr32_x8::<7>(w15), rotr32_x8::<18>(w15)),
            _mm256_srli_epi32::<3>(w15),
        );
        let w2 = w[i - 2];
        let s1 = _mm256_xor_si256(
            _mm256_xor_si256(rotr32_x8::<17>(w2), rotr32_x8::<19>(w2)),
            _mm256_srli_epi32::<10>(w2),
        );
        w[i] = _mm256_add_epi32(
            _mm256_add_epi32(w[i - 16], s0),
            _mm256_add_epi32(w[i - 7], s1),
        );
    }

    let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
    for i in 0..64 {
        let s1 = _mm256_xor_si256(
            _mm256_xor_si256(rotr32_x8::<6>(e), rotr32_x8::<11>(e)),
            rotr32_x8::<25>(e),
        );
        let ch = _mm256_xor_si256(_mm256_and_si256(e, f), _mm256_andnot_si256(e, g));
        let ki = _mm256_set1_epi32(K[i] as i32);
        let t1 = _mm256_add_epi32(
            _mm256_add_epi32(_mm256_add_epi32(h, s1), ch),
            _mm256_add_epi32(ki, w[i]),
        );
        let s0 = _mm256_xor_si256(
            _mm256_xor_si256(rotr32_x8::<2>(a), rotr32_x8::<13>(a)),
            rotr32_x8::<22>(a),
        );
        // maj(a,b,c) = (a & b) ^ (a & c) ^ (b & c) = (a & (b | c)) | (b & c)
        let maj = _mm256_or_si256(
            _mm256_and_si256(a, _mm256_or_si256(b, c)),
            _mm256_and_si256(b, c),
        );
        let t2 = _mm256_add_epi32(s0, maj);
        h = g;
        g = f;
        f = e;
        e = _mm256_add_epi32(d, t1);
        d = c;
        c = b;
        b = a;
        a = _mm256_add_epi32(t1, t2);
    }

    [
        _mm256_add_epi32(state[0], a),
        _mm256_add_epi32(state[1], b),
        _mm256_add_epi32(state[2], c),
        _mm256_add_epi32(state[3], d),
        _mm256_add_epi32(state[4], e),
        _mm256_add_epi32(state[5], f),
        _mm256_add_epi32(state[6], g),
        _mm256_add_epi32(state[7], h),
    ]
}

/// 8-way AVX2 midstate double-SHA-256 scanner over `[start_nonce .. start_nonce + count)`.
#[cfg(target_arch = "x86_64")]
#[target_feature(enable = "avx2")]
pub unsafe fn scan_midstate_avx2(
    midstate: &[u32; 8],
    tail12: &[u8; 12],
    start_nonce: u32,
    count: u32,
    top32_max: u32,
) -> Vec<(u32, [u8; 32])> {
    let mut hits = Vec::new();
    let mid_v = [
        _mm256_set1_epi32(midstate[0] as i32),
        _mm256_set1_epi32(midstate[1] as i32),
        _mm256_set1_epi32(midstate[2] as i32),
        _mm256_set1_epi32(midstate[3] as i32),
        _mm256_set1_epi32(midstate[4] as i32),
        _mm256_set1_epi32(midstate[5] as i32),
        _mm256_set1_epi32(midstate[6] as i32),
        _mm256_set1_epi32(midstate[7] as i32),
    ];
    let h0_v = [
        _mm256_set1_epi32(H0[0] as i32),
        _mm256_set1_epi32(H0[1] as i32),
        _mm256_set1_epi32(H0[2] as i32),
        _mm256_set1_epi32(H0[3] as i32),
        _mm256_set1_epi32(H0[4] as i32),
        _mm256_set1_epi32(H0[5] as i32),
        _mm256_set1_epi32(H0[6] as i32),
        _mm256_set1_epi32(H0[7] as i32),
    ];

    let w0 = _mm256_set1_epi32(u32::from_be_bytes([tail12[0], tail12[1], tail12[2], tail12[3]]) as i32);
    let w1 = _mm256_set1_epi32(u32::from_be_bytes([tail12[4], tail12[5], tail12[6], tail12[7]]) as i32);
    let w2 = _mm256_set1_epi32(u32::from_be_bytes([tail12[8], tail12[9], tail12[10], tail12[11]]) as i32);
    let pad_80 = _mm256_set1_epi32(0x8000_0000u32 as i32);
    let zero = _mm256_setzero_si256();
    let len_640 = _mm256_set1_epi32(640);
    let len_256 = _mm256_set1_epi32(256);

    let full_batches = count / 8;
    let mut w = [zero; 64];

    for b in 0..full_batches {
        let base = start_nonce.wrapping_add(b * 8);
        w[0] = w0;
        w[1] = w1;
        w[2] = w2;
        w[3] = _mm256_set_epi32(
            base.wrapping_add(7).swap_bytes() as i32,
            base.wrapping_add(6).swap_bytes() as i32,
            base.wrapping_add(5).swap_bytes() as i32,
            base.wrapping_add(4).swap_bytes() as i32,
            base.wrapping_add(3).swap_bytes() as i32,
            base.wrapping_add(2).swap_bytes() as i32,
            base.wrapping_add(1).swap_bytes() as i32,
            base.swap_bytes() as i32,
        );
        w[4] = pad_80;
        for k in 5..15 {
            w[k] = zero;
        }
        w[15] = len_640;

        let h1 = compress_8way(&mid_v, &mut w);

        for k in 0..8 {
            w[k] = h1[k];
        }
        w[8] = pad_80;
        for k in 9..15 {
            w[k] = zero;
        }
        w[15] = len_256;

        let h2 = compress_8way(&h0_v, &mut w);

        let mut h2_7 = [0u32; 8];
        _mm256_storeu_si256(h2_7.as_mut_ptr() as *mut __m256i, h2[7]);

        for lane in 0..8 {
            if h2_7[lane].swap_bytes() <= top32_max {
                let mut lanes = [[0u32; 8]; 8];
                for word_idx in 0..8 {
                    _mm256_storeu_si256(lanes[word_idx].as_mut_ptr() as *mut __m256i, h2[word_idx]);
                }
                // Check all matching lanes in this 8-pack in a single pass
                for l in lane..8 {
                    if h2_7[l].swap_bytes() <= top32_max {
                        let mut out = [0u8; 32];
                        for word_idx in 0..8 {
                            out[4 * word_idx..4 * word_idx + 4]
                                .copy_from_slice(&lanes[word_idx][l].to_be_bytes());
                        }
                        hits.push((base.wrapping_add(l as u32), out));
                    }
                }
                break;
            }
        }
    }

    let rem_start = start_nonce.wrapping_add(full_batches * 8);
    let rem_count = count % 8;
    if rem_count > 0 {
        hits.extend(crate::midstate::scan_midstate_scalar(
            midstate, tail12, rem_start, rem_count, top32_max,
        ));
    }
    hits
}

#[cfg(not(target_arch = "x86_64"))]
pub unsafe fn scan_midstate_avx2(
    midstate: &[u32; 8],
    tail12: &[u8; 12],
    start_nonce: u32,
    count: u32,
    top32_max: u32,
) -> Vec<(u32, [u8; 32])> {
    crate::midstate::scan_midstate_scalar(midstate, tail12, start_nonce, count, top32_max)
}
