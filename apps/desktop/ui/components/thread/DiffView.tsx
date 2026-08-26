/** Unified diff viewer for `edit` and `write` results (PLAN.md §12.2). */

const lineStyle = (kind: "add" | "del" | "hunk" | "ctx"): React.CSSProperties => ({
  padding: "0 var(--sp-2)",
  whiteSpace: "pre",
  color: kind === "add"
    ? "var(--ok)"
    : kind === "del"
    ? "var(--danger)"
    : kind === "hunk"
    ? "var(--text-3)"
    : "var(--text-2)",
  background: kind === "add"
    ? "color-mix(in srgb, var(--ok) 8%, transparent)"
    : kind === "del"
    ? "color-mix(in srgb, var(--danger) 8%, transparent)"
    : undefined,
});

export function DiffView({ diff }: { diff: string }) {
  const lines = diff.split("\n");

  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--r-1)",
        overflow: "auto",
        maxHeight: 360,
        fontFamily: "var(--mono)",
        fontSize: "var(--fs-1)",
        lineHeight: 1.5,
        background: "var(--surface-2)",
      }}
    >
      {lines.map((line, index) => {
        // The `---`/`+++` headers are noise once the card names the file.
        if (line.startsWith("---") || line.startsWith("+++")) return null;
        const kind = line.startsWith("@@")
          ? "hunk"
          : line.startsWith("+")
          ? "add"
          : line.startsWith("-")
          ? "del"
          : "ctx";
        return <div key={index} style={lineStyle(kind)}>{line || " "}</div>;
      })}
    </div>
  );
}
