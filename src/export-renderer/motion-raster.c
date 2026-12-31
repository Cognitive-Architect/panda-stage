// Private CPU path in the drawing worker. No imports, heap growth or runtime
// compiler. Rebuild the adjacent binary with LLVM 17 (also in Zig 0.12):
// clang -target wasm32-freestanding -msimd128 -O3 -fno-builtin -nostdlib -c motion-raster.c
// wasm-ld --no-entry --strip-all --export-memory --export=__heap_base --initial-memory=20971520 --max-memory=20971520 motion-raster.o -o motion-raster.wasm
#include <wasm_simd128.h>

typedef unsigned char Byte;
typedef unsigned int Index;
typedef struct { v128_t weight; Index first, second; } Pair;
static Pair columns[1920 / 2];

// Two RGBA pixels at once. Both axes use four fractional bits, so a
// channel's final weighted sum fits in 16 bits without intermediate rounding.
static inline v128_t horizontal(const Byte *row, Pair pair) {
  v128_t a = wasm_v128_load64_zero(row + pair.first);
  v128_t b = wasm_v128_load64_zero(row + pair.second);
  v128_t pixels = wasm_i32x4_shuffle(a, b, 0, 4, 1, 5);
  v128_t left = wasm_u16x8_extend_low_u8x16(pixels);
  v128_t right = wasm_u16x8_extend_high_u8x16(pixels);
  return wasm_i16x8_add(wasm_i16x8_shl(left, 4), wasm_i16x8_mul(wasm_i16x8_sub(right, left), pair.weight));
}

static inline v128_t sample(const Byte *row, Index stride, Pair pair, v128_t weight) {
  v128_t a = horizontal(row, pair);
  v128_t b = horizontal(row + stride, pair);
  v128_t sum = wasm_i16x8_add(wasm_i16x8_shl(a, 4), wasm_i16x8_mul(wasm_i16x8_sub(b, a), weight));
  return wasm_u16x8_shr(sum, 8);
}

static inline v128_t divide255(v128_t value) {
  v128_t rounded = wasm_i16x8_add(value, wasm_i16x8_splat(128));
  return wasm_u16x8_shr(wasm_i16x8_add(rounded, wasm_u16x8_shr(rounded, 8)), 8);
}

static inline v128_t over(v128_t src, v128_t dst) {
  v128_t alpha = wasm_i8x16_shuffle(src, src, 3,3,3,3, 7,7,7,7, 11,11,11,11, 15,15,15,15);
  v128_t weight = wasm_v128_not(alpha);
  v128_t low = divide255(wasm_u16x8_extmul_low_u8x16(weight, dst));
  v128_t high = divide255(wasm_u16x8_extmul_high_u8x16(weight, dst));
  return wasm_u8x16_add_sat(src, wasm_u8x16_narrow_i16x8(low, high));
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

__attribute__((export_name("draw")))
void draw(const Byte *src, Index sw, Index sh, Byte *dst, Index stride, Index width, Index height,
          double x0, double y0, double dx, double dy, int background) {
  if (width > 1920 || sw < 2 || sh < 2) return;
  for (Index x = 0; x < ((width + 3) & ~3u); x += 2) {
    Index u = coordinate(x0 + x * dx, sw), v = coordinate(x0 + (x + 1) * dx, sw);
    Index a = left(u, sw), b = left(v, sw);
    v128_t wa = wasm_i16x8_splat(u - a * 16), wb = wasm_i16x8_splat(v - b * 16);
    columns[x / 2] = (Pair){ wasm_i64x2_shuffle(wa, wb, 0, 2), a * 4, b * 4 };
  }
  for (Index y = 0; y < height; y++, dst += stride) {
    Index v = coordinate(y0 + y * dy, sh), top = left(v, sh);
    const Byte *row = src + top * sw * 4;
    v128_t wy = wasm_i16x8_splat(v - top * 16);
    for (Index x = 0; x < width; x += 4) {
      v128_t a = sample(row, sw * 4, columns[x / 2], wy);
      v128_t b = sample(row, sw * 4, columns[x / 2 + 1], wy);
      v128_t rgba = wasm_u8x16_narrow_i16x8(a, b);
      Byte *p = dst + x * 4;
      if (!background) rgba = over(rgba, wasm_v128_load(p));
      if (width - x >= 4) wasm_v128_store(p, rgba);
      else {
        wasm_v128_store32_lane(p, rgba, 0);
        if (width - x >= 2) wasm_v128_store32_lane(p + 4, rgba, 1);
        if (width - x >= 3) wasm_v128_store32_lane(p + 8, rgba, 2);
      }
    }
  }
}
