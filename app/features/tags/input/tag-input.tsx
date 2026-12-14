"use client";

import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { Tag, TagSuggestions } from "@/features/tags/model/tags";
import {
  MAX_TAG_NAME_LENGTH,
  MAX_TAGS_PER_MEMO,
  normalizeTagNames,
} from "@/features/tags/model/tags";

const optionClassName =
  "btn btn-ghost btn-sm h-auto min-h-8 shrink-0 justify-start whitespace-normal wrap-anywhere text-start";

export const TagInput = ({
  availableTags,
  categoryId,
  tagSuggestions,
  initialTags = [],
  value,
  inputId,
  name = "tags",
  onTagsChange,
  resetKey,
  queryValue,
  onQueryChange,
  compact = false,
}: {
  availableTags: ReadonlyArray<Tag>;
  categoryId?: string;
  tagSuggestions: TagSuggestions;
  initialTags?: ReadonlyArray<Tag>;
  value?: ReadonlyArray<Tag>;
  inputId: string;
  name?: string;
  onTagsChange?: (tags: Tag[]) => void;
  resetKey?: number | string;
  queryValue?: string;
  onQueryChange?: (query: string) => void;
  compact?: boolean;
}) => {
  const [selected, setSelected] = useState<Tag[]>([...initialTags]);
  const [queryState, setQueryState] = useState("");
  const query = queryValue ?? queryState;
  const setQuery = (next: string) => {
    setQueryState(next);
    onQueryChange?.(next);
  };
  const [error, setError] = useState<string>();
  const [isFocused, setIsFocused] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const suggestionsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (value) setSelected([...value]);
  }, [value]);

  const resetInput = useEffectEvent(() => {
    setSelected([...initialTags]);
    setQuery("");
    setError(undefined);
  });
  useEffect(() => {
    if (resetKey !== undefined) resetInput();
  }, [resetKey]);

  const addTag = (rawName: string) => {
    const normalized = normalizeTagNames([
      ...selected.map((tag) => tag.name),
      rawName,
    ]);
    if (!normalized.ok) {
      setError(normalized.message);
      return;
    }
    const name = normalized.names.at(-1);
    if (!name || selected.some((tag) => tag.name === name)) {
      setQuery("");
      return;
    }
    const existing = availableTags.find((tag) => tag.name === name);
    const nextSelected = [...selected, existing ?? { id: `new-${name}`, name }];
    setSelected(nextSelected);
    onTagsChange?.(nextSelected);
    setQuery("");
    setError(undefined);
  };

  const removeTag = (name: string) => {
    const nextSelected = selected.filter((tag) => tag.name !== name);
    setSelected(nextSelected);
    onTagsChange?.(nextSelected);
    setError(undefined);
  };

  const suggestedTags = categoryId
    ? (tagSuggestions.byCategory[categoryId] ?? [])
    : tagSuggestions.all;
  const candidates = (query ? availableTags : suggestedTags).filter(
    (tag) =>
      !selected.some((selectedTag) => selectedTag.name === tag.name) &&
      tag.name.toLocaleLowerCase("ja").includes(query.toLocaleLowerCase("ja")),
  );
  const freeformName = query.trim();
  const isAlreadySelected = selected.some((tag) => tag.name === freeformName);
  const isExistingTag = availableTags.some((tag) => tag.name === freeformName);
  const canCreateFreeform =
    freeformName.length > 0 &&
    !isAlreadySelected &&
    !isExistingTag &&
    normalizeTagNames([...selected.map((tag) => tag.name), freeformName]).ok;
  const hasSuggestions = canCreateFreeform || candidates.length > 0;
  const isOpen =
    isFocused && selected.length < MAX_TAGS_PER_MEMO && hasSuggestions;

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const suggestions = suggestionsRef.current;
    if (!compact || !isOpen || !anchor || !suggestions?.showPopover) return;

    suggestions.showPopover();
    const maxHeight = Number.parseFloat(
      getComputedStyle(suggestions).maxHeight,
    );
    const viewport = window.visualViewport;
    const positionSuggestions = () => {
      const { top, bottom } = anchor.getBoundingClientRect();
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportBottom =
        viewportTop + (viewport?.height ?? window.innerHeight);
      const spaceAbove = Math.max(0, top - viewportTop);
      const spaceBelow = Math.max(0, viewportBottom - bottom);
      const borderHeight = suggestions.offsetHeight - suggestions.clientHeight;
      const preferredHeight = Math.min(
        suggestions.scrollHeight + borderHeight,
        maxHeight,
      );
      const openAbove = spaceBelow < preferredHeight && spaceAbove > spaceBelow;
      const availableHeight = openAbove ? spaceAbove : spaceBelow;
      suggestions.style.positionArea = openAbove
        ? "block-start span-inline-end"
        : "block-end span-inline-end";
      suggestions.style.maxHeight = `${Math.min(maxHeight, availableHeight)}px`;
    };
    positionSuggestions();
    const observer = new ResizeObserver(positionSuggestions);
    observer.observe(anchor);
    observer.observe(suggestions);
    window.addEventListener("resize", positionSuggestions);
    window.addEventListener("scroll", positionSuggestions, true);
    viewport?.addEventListener("resize", positionSuggestions);
    viewport?.addEventListener("scroll", positionSuggestions);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", positionSuggestions);
      window.removeEventListener("scroll", positionSuggestions, true);
      viewport?.removeEventListener("resize", positionSuggestions);
      viewport?.removeEventListener("scroll", positionSuggestions);
    };
  }, [compact, isOpen]);

  return (
    <div className="flex flex-col gap-2">
      <div
        className="relative"
        ref={anchorRef}
        style={compact ? { anchorName: `--${inputId}-anchor` } : undefined}
      >
        <div className="input h-auto min-h-10 w-full flex-wrap gap-2 p-2">
          {selected.map((tag) => (
            <span
              className={`badge gap-1 pr-0 ${compact ? "max-w-full shrink-0" : ""} ${
                tag.name === freeformName
                  ? "badge-soft badge-primary"
                  : "badge-soft badge-info"
              }`}
              data-tag-chip={tag.name}
              key={tag.name}
            >
              <span
                className={compact ? "truncate" : undefined}
                title={tag.name}
              >
                #{tag.name}
              </span>
              <button
                aria-label={`${tag.name}を外す`}
                className="btn btn-circle btn-ghost btn-xs shrink-0 p-0 text-xs leading-none"
                onClick={() => removeTag(tag.name)}
                type="button"
              >
                <span aria-hidden="true">×</span>
              </button>
            </span>
          ))}
          <input
            aria-autocomplete="list"
            aria-controls={`${inputId}-suggestions`}
            aria-describedby={error ? `${inputId}-error` : undefined}
            aria-expanded={isOpen}
            className={`${compact ? "min-w-0 flex-[1_1_8rem]" : "min-w-32 flex-1"} border-0 bg-transparent p-0 outline-none`}
            id={inputId}
            maxLength={MAX_TAG_NAME_LENGTH}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (
                next instanceof Element &&
                next.closest(`#${CSS.escape(inputId)}-suggestions`)
              )
                return;
              setIsFocused(false);
            }}
            onFocus={() => setIsFocused(true)}
            onInput={(event) => {
              setQuery((event.currentTarget as HTMLInputElement).value);
              setError(undefined);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (selected.length >= MAX_TAGS_PER_MEMO) {
                setError(
                  `1つのメモに設定できるタグは${MAX_TAGS_PER_MEMO}個までです。`,
                );
                return;
              }
              addTag(query);
            }}
            placeholder={selected.length === 0 ? "タグを入力" : "タグを追加"}
            ref={inputRef}
            role="combobox"
            type="text"
            value={query}
          />
        </div>
        {isOpen && (
          <div
            className={`${compact ? "m-0" : "absolute inset-x-0 top-full z-10 mt-1"} rounded-box border-base-300 bg-base-100 flex max-h-60 flex-col overflow-x-hidden overflow-y-auto border p-1 shadow-sm`}
            id={`${inputId}-suggestions`}
            onBlur={(event) => {
              const next = event.relatedTarget;
              const list = event.currentTarget as HTMLElement;
              if (
                next === inputRef.current ||
                (next instanceof Node && list.contains(next))
              )
                return;
              setIsFocused(false);
            }}
            popover={compact ? "manual" : undefined}
            ref={suggestionsRef}
            role="listbox"
            style={
              compact
                ? {
                    positionAnchor: `--${inputId}-anchor`,
                    inset: "auto",
                    positionArea: "block-end span-inline-end",
                    positionTryFallbacks: "flip-inline",
                    width: "anchor-size(width)",
                  }
                : undefined
            }
          >
            {canCreateFreeform && (
              <button
                className={optionClassName}
                onClick={(event) => {
                  event.stopPropagation();
                  addTag(freeformName);
                  inputRef.current?.focus();
                }}
                onMouseDown={(event) => event.preventDefault()}
                role="option"
                type="button"
              >
                #{freeformName}を新しいタグとして追加
              </button>
            )}
            {(query ? candidates.slice(0, 8) : candidates).map((tag) => (
              <button
                className={optionClassName}
                key={tag.id}
                onClick={(event) => {
                  event.stopPropagation();
                  addTag(tag.name);
                  inputRef.current?.focus();
                }}
                onMouseDown={(event) => event.preventDefault()}
                role="option"
                type="button"
              >
                #{tag.name}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && (
        <p
          aria-live="polite"
          className="text-error text-sm"
          id={`${inputId}-error`}
        >
          {error}
        </p>
      )}
      <input
        name={name}
        type="hidden"
        value={JSON.stringify(selected.map((tag) => tag.name))}
      />
    </div>
  );
};
