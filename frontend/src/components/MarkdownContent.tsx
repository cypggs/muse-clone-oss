import { useState, isValidElement, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Check, Copy } from "lucide-react";

interface MarkdownContentProps {
  content: string;
  isStreaming?: boolean;
}

function extractPlainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractPlainText).join("");
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractPlainText(node.props.children);
  }
  return "";
}

function CodeBlock({
  language,
  children,
}: {
  language: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const raw = extractPlainText(children).replace(/\n$/, "");
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard restriction
    }
  };

  return (
    <div className="my-2.5 rounded-[12px] overflow-hidden border border-[var(--fill-divider)] bg-[var(--fill-code-block)]">
      <div className="px-3 py-1.5 border-b border-[var(--fill-divider)] flex items-center justify-between text-[11.5px] text-[var(--text-secondary)] select-none bg-black/[0.02] dark:bg-white/[0.02]">
        <span className="font-mono lowercase">{language || "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-black/5 dark:hover:bg-white/10 text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
        >
          {copied ? (
            <>
              <Check className="w-3 h-3 text-[var(--text-success)]" />
              <span>Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="p-3.5 overflow-x-auto text-[13px] leading-[1.55] font-mono m-0">
        <code>{children}</code>
      </pre>
    </div>
  );
}

export function MarkdownContent({
  content,
  isStreaming = false,
}: MarkdownContentProps) {
  return (
    <div className="muse-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          },
          pre({ children }) {
            return <>{children}</>;
          },
          code({ className, children, ...rest }) {
            const match = /language-([\w-]+)/.exec(className || "");
            const text = extractPlainText(children);
            const isBlock = Boolean(match) || text.includes("\n");

            if (isBlock) {
              return (
                <CodeBlock language={match?.[1] ?? "text"}>
                  {children}
                </CodeBlock>
              );
            }

            return (
              <code
                className="px-1.5 py-0.5 rounded-[6px] bg-black/[0.06] dark:bg-white/[0.11] font-mono text-[13.5px]"
                {...rest}
              >
                {children}
              </code>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
      {isStreaming && (
        <span
          aria-hidden="true"
          className="inline-block w-2 h-4 ml-1 align-middle rounded-sm bg-[var(--text-secondary)] animate-pulse"
        />
      )}
    </div>
  );
}
