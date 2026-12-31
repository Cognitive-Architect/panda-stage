// Private CPU path in the drawing worker. No imports, heap growth or runtime
// compiler. Rebuild the adjacent binary with LLVM 17 (also in Zig 0.12):
// clang -target wasm32-freestanding -msimd128 -mrelaxed-simd -O3 -fno-builtin -nostdlib -c motion-raster.c
// wasm-ld --no-entry --strip-all --export-memory --export=__heap_base --initial-memory=20971520 --max-memory=20971520 motion-raster.o -o motion-raster.wasm
#include <wasm_simd128.h>

typedef unsigned char Byte;
typedef unsigned int Index;
typedef struct { v128_t weight; v128_t mask; Index first, second; } Pair;
static Pair columns[1920 / 2];

static inline v128_t divide255(v128_t value) {
  v128_t rounded = wasm_i16x8_add(value, wasm_i16x8_splat(128));
  return wasm_u16x8_shr(wasm_i16x8_add(rounded, wasm_u16x8_shr(rounded, 8)), 8);
}

static inline v128_t mulDiv255Rounded(v128_t pixels, v128_t weight) {
  v128_t low = divide255(wasm_u16x8_extmul_low_u8x16(weight, pixels));
  v128_t high = divide255(wasm_u16x8_extmul_high_u8x16(weight, pixels));
  return wasm_u8x16_narrow_i16x8(low, high);
}

static inline v128_t alphas(v128_t src) {
  return wasm_i8x16_shuffle(src, src, 3,3,3,3, 7,7,7,7, 11,11,11,11, 15,15,15,15);
}

static inline int opaque4(v128_t rgba) {
  return (wasm_i8x16_bitmask(wasm_i8x16_eq(rgba, wasm_i8x16_splat(-1))) & 0x8888) == 0x8888;
}

// Premultiply once in private memory. Bias the channels by -128 for
// the signed dot product. Undo that bias after the final interpolation.
__attribute__((export_name("prepare")))
int prepare(Byte *pixels, Index size) {
  int opaque = 1;
  Index i = 0;
  for (; i + 16 <= size; i += 16) {
    v128_t v = wasm_v128_load(pixels + i);
    if (!opaque4(v)) {
      opaque = 0;
      v = mulDiv255Rounded(v, wasm_v128_or(alphas(v), wasm_i32x4_splat(0xff000000)));
    }
    wasm_v128_store(pixels + i, wasm_v128_xor(v, wasm_i8x16_splat(-128)));
  }
  for (; i < size; i += 4) {
    Byte *p = pixels + i;
    if (p[3] != 255) {
      opaque = 0;
      for (Index k = 0; k < 3; k++) p[k] = (p[k] * p[3] + 127) / 255;
    }
    for (Index k = 0; k < 4; k++) p[k] ^= 128;
  }
  return opaque;
}

static inline v128_t horizontal(const Byte *row, Pair pair, int packed) {
  v128_t ab = packed ? wasm_v128_load(row + pair.first) :
    wasm_v128_load64_lane(row + pair.second, wasm_v128_load64_zero(row + pair.first), 1);
  // Mask indices stay in 0..15. Weights are 0..16 and sum to 16 per
  // pair, so neither relaxed instruction has platform-dependent results.
  v128_t pairs = wasm_i8x16_relaxed_swizzle(ab, pair.mask);
  return wasm_i16x8_relaxed_dot_i8x16_i7x16(pairs, pair.weight);
}

static inline v128_t sample(const Byte *row, Index stride, Pair pair, v128_t weight, int packed) {
  v128_t a = horizontal(row, pair, packed);
  v128_t b = horizontal(row + stride, pair, packed);
  // Four fractional bits per axis: the weighted result is in [-32768, 32512].
  v128_t sum = wasm_i16x8_add(wasm_i16x8_shl(a, 4), wasm_i16x8_mul(wasm_i16x8_sub(b, a), weight));
  return wasm_u16x8_shr(sum, 8);
}

static inline v128_t over(v128_t src, v128_t dst) {
  return wasm_u8x16_add_sat(src, mulDiv255Rounded(dst, wasm_v128_not(alphas(src))));
}

static inline v128_t weights(Index right) {
  return wasm_i16x8_splat((right << 8) | (16 - right));
}

static inline Index coordinate(double pos, Index size) {
  if (pos <= 0) return 0;
  if (pos >= size - 1) return (size - 1) * 16;
  return (Index)(pos * 16);
}

// Load two neighbours even at the edge, giving the outside pixel zero weight.
static inline Index left(Index fixed, Index size) {
  return (fixed >> 4) < size - 1 ? fixed >> 4 : size - 2;
}

// Specialize the inner loop once per scanline, outside the four-pixel groups.
static inline __attribute__((always_inline)) void scanline(const Byte *row, Index step, Byte *dst,
    Index width, v128_t wy, int packed, int background) {
  for (Index x = 0; x < width; x += 4) {
    v128_t a = sample(row, step, columns[x / 2], wy, packed);
    v128_t b = sample(row, step, columns[x / 2 + 1], wy, packed);
    v128_t rgba = wasm_v128_xor(wasm_u8x16_narrow_i16x8(a, b), wasm_i8x16_splat(-128));
    Byte *p = dst + x * 4;
    if (!background) {
      if (!wasm_v128_any_true(rgba)) continue;
      if (!opaque4(rgba)) rgba = over(rgba, wasm_v128_load(p));
    }
    if (width - x >= 4) wasm_v128_store(p, rgba);
    else {
      wasm_v128_store32_lane(p, rgba, 0);
      if (width - x >= 2) wasm_v128_store32_lane(p + 4, rgba, 1);
      if (width - x >= 3) wasm_v128_store32_lane(p + 8, rgba, 2);
    }
  }
}

__attribute__((export_name("draw")))
void draw(const Byte *src, Index sw, Index sh, Byte *dst, Index stride, Index width, Index height,
          double x0, double y0, double dx, double dy, int background) {
  if (width > 1920 || sw < 2 || sh < 2) return;
  // When the two left samples are at most two pixels apart, both pairs
  // fit in one load. At the right edge move the load back into the row.
  int packed = sw >= 4 && dx < 2;
  for (Index x = 0; x < ((width + 3) & ~3u); x += 2) {
    Index u = coordinate(x0 + x * dx, sw), v = coordinate(x0 + (x + 1) * dx, sw);
    Index a = left(u, sw), b = left(v, sw);
    v128_t wa = weights(u - a * 16), wb = weights(v - b * 16);
    Index base = packed && a > sw - 4 ? sw - 4 : a;
    v128_t lanes = wasm_i8x16_const(0,4,1,5,2,6,3,7,0,4,1,5,2,6,3,7);
    v128_t first = wasm_i8x16_splat((a - base) * 4);
    v128_t second = wasm_i8x16_splat(packed ? (b - base) * 4 : 8);
    v128_t mask = wasm_i8x16_add(lanes, wasm_i64x2_shuffle(first, second, 0, 2));
    columns[x / 2] = (Pair){ wasm_i64x2_shuffle(wa, wb, 0, 2), mask, base * 4, b * 4 };
  }
  for (Index y = 0; y < height; y++, dst += stride) {
    Index v = coordinate(y0 + y * dy, sh), top = left(v, sh);
    const Byte *row = src + top * sw * 4;
    v128_t wy = wasm_i16x8_splat(v - top * 16);
    if (packed && background) scanline(row, sw * 4, dst, width, wy, 1, 1);
    else if (packed) scanline(row, sw * 4, dst, width, wy, 1, 0);
    else scanline(row, sw * 4, dst, width, wy, 0, background);
  }
}
