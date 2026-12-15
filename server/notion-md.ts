// Converts a repo markdown file into Notion's "enhanced markdown" for the
// Notion Markdown API: <table> tags instead of pipe tables, tab-indented
// nested lists, <br> for hard breaks, headings capped at h4, soft line
// breaks joined into spaces, frontmatter dropped, toggles as <details> with
// tab-indented children.

import type * as M from "mdast";
import { groupToggles, parseMarkdown, stringifyMarkdown } from "../web/markdown/convert";

const STYLE = { bullet: "-", emphasis: "*", strong: "*" } as const;

function inline(children: M.PhrasingContent[]): string {
  const mapBreaks = (nodes: M.PhrasingContent[]): M.PhrasingContent[] =>
    nodes.map((n) => {
      if (n.type === "break") return { type: "html", value: "<br>" };
      if ("children" in n)
        return {
          ...n,
          children: mapBreaks(n.children as M.PhrasingContent[]),
        } as M.PhrasingContent;
      return n;
    });
  const md = stringifyMarkdown(
    { type: "root", children: [{ type: "paragraph", children: mapBreaks(children) }] },
    STYLE,
  );
  return md.trim().replace(/\n/g, " ");
}

function block(node: M.RootContent, depth: number): string[] {
  const pad = "\t".repeat(depth);
  switch (node.type) {
    case "heading":
      return [`${pad}${"#".repeat(Math.min(node.depth, 4))} ${inline(node.children)}`];
    case "paragraph": {
      // A paragraph of only images (two or more) becomes Notion columns, one image
      // each, matching how the editor shows it side by side (Jesse, 2026-10-04).
      const images = node.children.filter((c) => c.type === "image");
      const onlyImages =
        images.length >= 2 &&
        node.children.every((c) => c.type === "image" || (c.type === "text" && !c.value.trim()));
      if (onlyImages) {
        return [
          `${pad}<columns>`,
          ...images.flatMap((img) => [
            `${pad}\t<column>`,
            `${pad}\t\t${inline([img])}`,
            `${pad}\t</column>`,
          ]),
          `${pad}</columns>`,
        ];
      }
      return [`${pad}${inline(node.children)}`];
    }
    case "thematicBreak":
      return [`${pad}---`];
    case "blockquote": {
      const parts = node.children.map((c) =>
        c.type === "paragraph" ? inline(c.children) : block(c, 0).join("<br>"),
      );
      return [`${pad}> ${parts.join("<br>")}`];
    }
    case "code":
      return [
        `${pad}\`\`\`${node.lang ?? ""}`,
        ...node.value.split("\n").map((l) => pad + l),
        `${pad}\`\`\``,
      ];
    case "list": {
      const out: string[] = [];
      node.children.forEach((item, i) => {
        const marker =
          typeof item.checked === "boolean"
            ? `- [${item.checked ? "x" : " "}] `
            : node.ordered
              ? `${(node.start ?? 1) + i}. `
              : "- ";
        const [first, ...rest] = item.children;
        out.push(`${pad}${marker}${first?.type === "paragraph" ? inline(first.children) : ""}`);
        const children = first?.type === "paragraph" ? rest : item.children;
        for (const c of groupToggles(children as M.RootContent[])) out.push(...block(c, depth + 1));
      });
      return out;
    }
    case "table": {
      const rows = node.children.map(
        (row) =>
          `<tr>${row.children.map((cell) => `<td>${inline(cell.children)}</td>`).join("")}</tr>`,
      );
      return [`${pad}<table header-row="true">`, ...rows.map((r) => pad + r), `${pad}</table>`];
    }
    case "toggle":
      return [
        `${pad}<details>`,
        `${pad}<summary>${inline(node.summary)}</summary>`,
        ...node.children.flatMap((c) => block(c, depth + 1)),
        `${pad}</details>`,
      ];
    case "html":
      return [pad + node.value];
    case "yaml":
    case "definition":
      return [];
    default:
      return [];
  }
}

export function toNotionMarkdown(src: string, pageTitle?: string): string {
  const root = parseMarkdown(src);
  let children = groupToggles(root.children.filter((c) => c.type !== "yaml"));
  const first = children[0];
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  if (
    first?.type === "heading" &&
    first.depth === 1 &&
    pageTitle &&
    norm(inline(first.children)) === norm(pageTitle)
  ) {
    children = children.slice(1);
  }
  // Notion's markdown is one block per line: blank lines aren't separators.
  return children.map((c) => block(c, 0).join("\n")).join("\n") + "\n";
}

export function firstHeading(src: string): string | null {
  const first = parseMarkdown(src).children.find((c) => c.type !== "yaml");
  return first?.type === "heading" && first.depth === 1 ? inline(first.children) : null;
}
