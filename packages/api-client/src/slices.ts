import type { SliceLinks } from "./types";

/**
 * Заголовок серверного зрізу (`format: "aerotunnel.slice/1"`). Не входить в OpenAPI
 * (це вміст артефакту в MinIO), тому описаний тут за контрактом воркера.
 */
export interface ServerSliceHeader {
  format: "aerotunnel.slice/1";
  field: string;
  units?: string;
  axis: "x" | "y" | "z";
  position: number;
  plane_axes: [string, string];
  /** [rows, cols] */
  shape: [number, number];
  /** [u0, u1, v0, v1] у метрах */
  bounds: [number, number, number, number];
  dtype: "float32";
  endianness: "little";
  layout: string;
}

export interface ServerSlice {
  header: ServerSliceHeader;
  /** row-major, NaN = поза розрахунковою областю/всередині тіла. */
  data: Float32Array;
}

/** Завантажує заголовок і `.bin` зрізу за підписаними URL. */
export async function fetchServerSlice(
  links: Pick<SliceLinks, "header_url" | "data_url">,
  doFetch: typeof fetch = (...a) => fetch(...a),
): Promise<ServerSlice> {
  const [h, b] = await Promise.all([doFetch(links.header_url), doFetch(links.data_url)]);
  if (!h.ok || !b.ok) throw new Error(`slice: HTTP ${h.status}/${b.status}`);
  const header = (await h.json()) as ServerSliceHeader;
  const buf = await b.arrayBuffer();
  const [rows, cols] = header.shape;
  if (buf.byteLength !== rows * cols * 4) throw new Error("slice: розмір .bin не збігається з shape");
  // Little-endian на всіх цільових платформах; копія вирівнює пам'ять.
  return { header, data: new Float32Array(buf) };
}
