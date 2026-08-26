/**
 * Markdown rendering (PLAN.md §12.2).
 *
 * react-markdown + remark-gfm + rehype-highlight, with the highlight theme
 * mapped onto our own tokens so code never introduces a colour the design system
 * does not own.
 */

import { memo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";

interface CodeProps {
  className?: string;
  children?: React.ReactNode;
}

/** Code block with a header bar: language on the left, copy on the right. */
function CodeBlock({ className, children }: CodeProps) {
  const [copied, setCopied] = useState(false);
  const language = /language-(\w+)/.exec(className ?? "")?.[1] ?? "";
  const text = String(children ?? "");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard is unavailable in some webview configurations.
    }
  };

  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--r-2)",
        overflow: "hidden",
        margin: "var(--sp-3) 0",
        background: "var(--surface-2)",
      }}
    >
      <div
        className="row"
        style={{
          justifyContent: "space-between",
          padding: "2px var(--sp-2)",
          borderBottom: "1px solid var(--border)",
          fontSize: "var(--fs-0)",
          color: "var(--text-3)",
        }}
      >
        <span>{language || "text"}</span>
        <button type="button" onClick={() => void copy()} className="dim">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre
        style={{
          margin: 0,
          padding: "var(--sp-3)",
          overflowX: "auto",
          fontSize: "var(--fs-1)",
          lineHeight: 1.55,
        }}
      >
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children, ...rest }) => {
            // Inline code has no language class and no newline.
            const isBlock = Boolean(className) || String(children).includes("\n");
            if (!isBlock) {
              return (
                <code
                  {...rest}
                  style={{
                    background: "var(--surface-2)",
                    border: "1px solid var(--border)",
                    borderRadius: "var(--r-1)",
                    padding: "0 3px",
                  }}
                >
                  {children}
                </code>
              );
            }
            return <CodeBlock className={className}>{children}</CodeBlock>;
          },
          a: ({ children, href }) => (
            <a href={href} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
              {children}
            </a>
          ),
          table: ({ children }) => (
            <div style={{ overflowX: "auto", maxWidth: "100%" }}>
              <table style={{ borderCollapse: "collapse", fontSize: "var(--fs-1)" }}>
                {children}
              </table>
            </div>
          ),
          th: ({ children }) => (
            <th
              style={{
                border: "1px solid var(--border)",
                padding: "var(--sp-1) var(--sp-2)",
                textAlign: "left",
                background: "var(--surface-2)",
              }}
            >
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td style={{ border: "1px solid var(--border)", padding: "var(--sp-1) var(--sp-2)" }}>
              {children}
            </td>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
