type MemoListSort = "asc" | "desc";
type MemoListType = "ai" | "link" | "normal";
type MemoListAttachment = "with" | "without";

export type MemoListQuery = {
  sort: MemoListSort;
  page: number;
  type?: MemoListType;
  attachment?: MemoListAttachment;
  tag?: string;
};

const readSingleValue = (
  searchParams: URLSearchParams,
  name: string,
): string | undefined => {
  const values = searchParams.getAll(name);
  return values.length === 1 && values[0] ? values[0] : undefined;
};

export const parseMemoListQuery = (
  searchParams: URLSearchParams,
  ownedTagIds: ReadonlySet<string>,
): MemoListQuery => {
  const sortValue = readSingleValue(searchParams, "sort");
  const typeValue = readSingleValue(searchParams, "type");
  const attachmentValue = readSingleValue(searchParams, "attachment");
  const tagValue = readSingleValue(searchParams, "tag");
  const pageValue = readSingleValue(searchParams, "page");
  const page =
    pageValue && /^[1-9]\d*$/.test(pageValue) ? Number(pageValue) : 1;

  return {
    sort: sortValue === "asc" ? "asc" : "desc",
    page:
      Number.isSafeInteger(page) && Number.isSafeInteger((page - 1) * 20)
        ? page
        : 1,
    type:
      typeValue === "ai" || typeValue === "link" || typeValue === "normal"
        ? typeValue
        : undefined,
    attachment:
      attachmentValue === "with" || attachmentValue === "without"
        ? attachmentValue
        : undefined,
    tag: tagValue && ownedTagIds.has(tagValue) ? tagValue : undefined,
  };
};

const toMemoListSearchParams = (query: MemoListQuery) => {
  const searchParams = new URLSearchParams();
  if (query.sort === "asc") searchParams.set("sort", "asc");
  if (query.page > 1) searchParams.set("page", String(query.page));
  if (query.type) searchParams.set("type", query.type);
  if (query.attachment) searchParams.set("attachment", query.attachment);
  if (query.tag) searchParams.set("tag", query.tag);
  return searchParams;
};

export const buildMemoListUrl = (pathname: string, query: MemoListQuery) => {
  const search = toMemoListSearchParams(query).toString();
  return search ? `${pathname}?${search}` : pathname;
};

const firstPageUrl = (pathname: string, query: MemoListQuery) =>
  buildMemoListUrl(pathname, { ...query, page: 1 });

export const memoCategoryUrl = (categoryId: string, query: MemoListQuery) =>
  firstPageUrl(`/categories/${categoryId}`, query);

export const memoListFilterUrl = (
  pathname: string,
  form: FormData,
  ownedTagIds: ReadonlySet<string>,
) => {
  const params = new URLSearchParams();
  form.forEach((value, name) => {
    if (typeof value === "string") params.append(name, value);
  });
  return firstPageUrl(pathname, parseMemoListQuery(params, ownedTagIds));
};

export const getEmptyMemoListRedirectUrl = (
  pathname: string,
  query: MemoListQuery,
  itemCount: number,
) =>
  query.page > 1 && itemCount === 0 ? firstPageUrl(pathname, query) : undefined;

export const replaceMemoListTag = (
  pathname: string,
  query: MemoListQuery,
  tag: string,
) => firstPageUrl(pathname, { ...query, tag });

export const getSafeMemoListReturnTo = (
  value: string | undefined,
  ownedTagIds: ReadonlySet<string>,
) => {
  if (!value?.startsWith("/") || value.startsWith("//")) return "/";

  const url = new URL(value, "https://my-memo.invalid");
  if (
    url.hash ||
    (url.pathname !== "/" && !/^\/categories\/[^/?#]+$/.test(url.pathname))
  ) {
    return "/";
  }

  return buildMemoListUrl(
    url.pathname,
    parseMemoListQuery(url.searchParams, ownedTagIds),
  );
};
