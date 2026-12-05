declare module 'jpeg-js' {
  export interface RawImageData<T> {
    width: number;
    height: number;
    data: T;
  }
  export interface BufferRet {
    data: Uint8Array;
    width: number;
    height: number;
  }
  export function encode(imgData: RawImageData<Uint8Array>, quality?: number): BufferRet;
  export default { encode };
}
