function readUnsigned(bytes, start) {
  let value = 0;
  for (let offset = 0; offset < 5 && start + offset < bytes.length; offset++) {
    const byte = bytes[start + offset];
    value += (byte & 127) * 2 ** (7 * offset);
    if (byte < 128 && value <= 0xffffffff) return { value, end: start + offset + 1 };
  }
  throw new Error('无法读取解码器的 WebAssembly 内存限制。');
}

export function limitWasmMemory(wasm, pageLimit) {
  for (let offset = 8; offset < wasm.length;) {
    const section = wasm[offset++];
    const size = readUnsigned(wasm, offset);
    offset = size.end + size.value;
    if (offset > wasm.length) break;
    if (section !== 5) continue;
    const start = size.end;
    const memory = readUnsigned(wasm, start + 2);
    const maximum = readUnsigned(wasm, memory.end);
    if (wasm[start] !== 1 || wasm[start + 1] !== 1 || memory.value > pageLimit || maximum.end !== offset) break;
    if (maximum.value > pageLimit) {
      // Keep the encoded section size unchanged.
      let remaining = pageLimit;
      for (let index = memory.end; index < offset; index++) {
        wasm[index] = (remaining & 127) | (index + 1 < offset ? 128 : 0);
        remaining >>>= 7;
      }
      if (remaining) break;
    }
    return wasm;
  }
  throw new Error('无法限制解码器的 WebAssembly 内存。');
}
