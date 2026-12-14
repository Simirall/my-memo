import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "@/tests/browser/render";
import { navigation } from "../../../../tests/setup/navigation";
import { SettingsLayout } from "./settings-layout";

function mount(path: "/settings/categories" | "/settings/files") {
  navigation.path = path;
  const container = document.createElement("div");
  document.body.appendChild(container);
  render(<SettingsLayout>{null}</SettingsLayout>, container);
}

afterEach(() => {
  navigation.path = "/";
  document.body.replaceChildren();
});

describe("設定レイアウト", () => {
  it("設定メニューをURLリンクとして表示し現在地を示す", async () => {
    mount("/settings/categories");

    await expect
      .element(page.getByRole("link", { name: "アカウント" }))
      .toHaveAttribute("href", "/settings/account");
    await expect
      .element(page.getByRole("link", { name: "プラン" }))
      .toHaveAttribute("href", "/settings/plan");
    await expect
      .element(page.getByRole("link", { name: "カテゴリー" }))
      .toHaveAttribute("aria-current", "page");
    await expect
      .element(page.getByRole("link", { name: "タグ" }))
      .toHaveAttribute("href", "/settings/tags");
    await expect
      .element(page.getByRole("link", { name: "ファイル" }))
      .toHaveAttribute("href", "/settings/files");
  });

  it("ファイル設定ではファイルの現在地を示す", async () => {
    mount("/settings/files");

    await expect
      .element(page.getByRole("link", { name: "ファイル" }))
      .toHaveAttribute("aria-current", "page");
  });
});
