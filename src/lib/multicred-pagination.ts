export type MulticredPagination = {
  page: number;
  pageSize: 25 | 50 | 100;
  total: number;
  hasMore: boolean;
};

export function readMulticredPage(params: URLSearchParams) {
  if (!params.has("page") && !params.has("pageSize")) return null;
  const raw = params.get("page") ?? "1";
  const size = params.get("pageSize") ?? "25";
  if (!/^[1-9]\d{0,8}$/.test(raw) || !["25", "50", "100"].includes(size))
    throw Error("INVALID_PAGE");
  return { page: Number(raw), pageSize: Number(size) as 25 | 50 | 100 };
}

export function multicredPagination(
  request: NonNullable<ReturnType<typeof readMulticredPage>>,
  total: number
): MulticredPagination {
  const page = Math.min(request.page, Math.max(1, Math.ceil(total / request.pageSize)));
  return { page, pageSize: request.pageSize, total, hasMore: page * request.pageSize < total };
}
