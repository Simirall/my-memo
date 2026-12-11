"use client";
import { type SyntheticEvent, useEffect, useRef } from "react";
import { AppLink } from "@/components/app-link";
import { useAppRouter } from "@/components/navigation";

import type { MemoListQuery } from "@/features/memos/list/query/memo-list-query";
import type { Tag } from "@/features/tags/model/tags";
import { MEMO_LIST_CONTROLS_OPEN_COOKIE } from "./memo-list-controls-state";

function positionPicker(select: HTMLSelectElement) {
  const categoryBar = document.getElementById("memo-category-bar");
  if (!CSS.supports("appearance", "base-select") || !categoryBar) return;

  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportWidth = viewport?.width ?? document.documentElement.clientWidth;
  const viewportBottom = viewportTop + (viewport?.height ?? window.innerHeight);
  const safeTop =
    Math.max(viewportTop, categoryBar.getBoundingClientRect().bottom) + 4;
  const safeBottom = Math.max(safeTop, viewportBottom - 4);
  const { top, bottom, left, width } = select.getBoundingClientRect();
  const rem = Number.parseFloat(
    getComputedStyle(document.documentElement).fontSize,
  );
  const rowHeight =
    select.options[0]?.getBoundingClientRect().height || 2.25 * rem;
  const preferredHeight = Math.min(
    rowHeight * select.options.length + 1.25 * rem,
    24 * rem,
    window.innerHeight * 0.7,
    safeBottom - safeTop,
  );
  const below = Math.max(safeTop, bottom + 4);
  const above = Math.min(safeBottom, top - 4);
  const openAbove =
    below + preferredHeight > safeBottom && above - safeTop >= preferredHeight;
  const pickerTop = openAbove
    ? above - preferredHeight
    : Math.min(below, safeBottom - preferredHeight);
  const pickerBottom = openAbove ? above : safeBottom;
  const pickerWidth = Math.min(width, viewportWidth);
  const pickerLeft = Math.max(
    viewportLeft,
    Math.min(left, viewportLeft + viewportWidth - pickerWidth),
  );
  select.style.setProperty("--memo-picker-top", `${pickerTop}px`);
  select.style.setProperty(
    "--memo-picker-bottom",
    `${window.innerHeight - pickerBottom}px`,
  );
  select.style.setProperty("--memo-picker-align", openAbove ? "end" : "start");
  select.style.setProperty("--memo-picker-height", `${preferredHeight}px`);
  select.style.setProperty("--memo-picker-left", `${pickerLeft}px`);
  select.style.setProperty("--memo-picker-width", `${pickerWidth}px`);
  select.dataset.pickerPositioned = "";
}

function preparePicker(event: SyntheticEvent) {
  if (event.target instanceof Element) {
    const select = event.target.closest("select");
    if (select) positionPicker(select);
  }
}

export default function MemoListControls({
  action,
  initialOpen = false,
  query,
  tags,
}: {
  action: string;
  initialOpen?: boolean;
  query: MemoListQuery;
  tags: ReadonlyArray<Tag>;
}) {
  const router = useAppRouter();
  const detailsRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (!CSS.supports("selector(select:open)")) return;
    const updateOpenPicker = () => {
      const select = detailsRef.current?.querySelector("select:open");
      if (select instanceof HTMLSelectElement) positionPicker(select);
    };
    const viewport = window.visualViewport;
    window.addEventListener("scroll", updateOpenPicker);
    window.addEventListener("resize", updateOpenPicker);
    viewport?.addEventListener("scroll", updateOpenPicker);
    viewport?.addEventListener("resize", updateOpenPicker);
    return () => {
      window.removeEventListener("scroll", updateOpenPicker);
      window.removeEventListener("resize", updateOpenPicker);
      viewport?.removeEventListener("scroll", updateOpenPicker);
      viewport?.removeEventListener("resize", updateOpenPicker);
    };
  }, []);
  const persistOpenState = (
    event: React.SyntheticEvent<HTMLDetailsElement>,
  ) => {
    const details = event.currentTarget as HTMLDetailsElement;
    // biome-ignore lint/suspicious/noDocumentCookie: 次のGETより前に同期的にSSR用の状態を保存する。
    document.cookie = `${MEMO_LIST_CONTROLS_OPEN_COOKIE}=${details.open ? "1" : "0"}; Path=/; SameSite=Lax`;
  };

  const submit = (event: React.ChangeEvent<HTMLSelectElement>) => {
    const select = event.currentTarget as HTMLSelectElement;
    const form = select.form;
    if (!form) return;

    const searchParams = new URLSearchParams();
    new FormData(form).forEach((value, name) => {
      if (
        typeof value === "string" &&
        value &&
        (name !== "sort" || value !== "desc")
      ) {
        searchParams.set(name, value);
      }
    });
    const search = searchParams.toString();
    void router.push(search ? `${action}?${search}` : action);
  };

  return (
    <details
      className="memo-list-controls collapse-arrow rounded-box bg-base-200 collapse"
      onToggle={persistOpenState}
      open={initialOpen}
      ref={detailsRef}
    >
      <summary className="collapse-title py-2 font-semibold">
        並べ替え・絞り込み
      </summary>
      <div className="collapse-content">
        <form
          action={action}
          className="w-full"
          method="get"
          onFocusCapture={preparePicker}
          onKeyDownCapture={preparePicker}
          onPointerDownCapture={preparePicker}
        >
          <fieldset className="fieldset">
            <div className="flex flex-wrap items-end gap-3">
              <label className="fieldset min-w-36 flex-1" htmlFor="memo-sort">
                <span className="fieldset-legend">作成時間</span>
                <select
                  className="select w-full"
                  id="memo-sort"
                  name="sort"
                  onChange={submit}
                  value={query.sort ?? ""}
                >
                  <option value="desc">新しい順</option>
                  <option value="asc">古い順</option>
                </select>
              </label>
              <label className="fieldset min-w-40 flex-1" htmlFor="memo-type">
                <span className="fieldset-legend">種類</span>
                <select
                  className="select w-full"
                  id="memo-type"
                  name="type"
                  onChange={submit}
                  value={query.type ?? ""}
                >
                  <option value="">指定なし</option>
                  <option value="normal">通常メモ</option>
                  <option value="link">リンク付きメモ</option>
                  <option value="ai">AI要約メモ</option>
                </select>
              </label>
              <label
                className="fieldset min-w-40 flex-1"
                htmlFor="memo-attachment"
              >
                <span className="fieldset-legend">添付ファイル</span>
                <select
                  className="select w-full"
                  id="memo-attachment"
                  name="attachment"
                  onChange={submit}
                  value={query.attachment ?? ""}
                >
                  <option value="">指定なし</option>
                  <option value="with">あり</option>
                  <option value="without">なし</option>
                </select>
              </label>
              <label className="fieldset min-w-40 flex-1" htmlFor="memo-tag">
                <span className="fieldset-legend">タグ</span>
                <select
                  className="select w-full"
                  id="memo-tag"
                  name="tag"
                  onChange={submit}
                  value={query.tag ?? ""}
                >
                  <option value="">指定なし</option>
                  {tags.map((tag) => (
                    <option key={tag.id} value={tag.id}>
                      #{tag.name}
                    </option>
                  ))}
                </select>
              </label>
              <div>
                <AppLink
                  className="btn btn-soft btn-warning mb-1"
                  href={action}
                >
                  すべて解除
                </AppLink>
              </div>
            </div>
          </fieldset>
        </form>
      </div>
    </details>
  );
}
