import { useState } from "react";
import ReactMarkdown from "react-markdown";
import Quiz from "./Quiz.jsx";
import LoadingState from "./LoadingState.jsx";

// Plain text of a Markdown AST node (used for the code block's Copy button).
function nodeText(node) {
  if (!node) return "";
  if (node.type === "text") return node.value;
  return (node.children || []).map(nodeText).join("");
}

// Fenced code blocks get a header with the language and a Copy button.
function CodeBlock({ node, children }) {
  const [copied, setCopied] = useState(false);
  const codeNode = node?.children?.[0];
  const languageClass = (codeNode?.properties?.className || []).find((c) => String(c).startsWith("language-"));
  const language = languageClass ? String(languageClass).replace("language-", "") : "code";

  function copy() {
    navigator.clipboard
      ?.writeText(nodeText(codeNode).replace(/\n$/, ""))
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  }

  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{language}</span>
        <button type="button" className="code-block-copy" onClick={copy}>
          {copied ? "Copied ✓" : "Copy"}
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  );
}

// react-markdown never renders raw HTML from the text, so AI output can't
// inject scripts into the page. External links open safely in a new tab.
const markdownComponents = {
  pre: CodeBlock,
  a: ({ node, ...props }) => <a {...props} target="_blank" rel="noopener noreferrer" />,
};

function Markdown({ children }) {
  return (
    <div className="markdown">
      <ReactMarkdown components={markdownComponents}>{children}</ReactMarkdown>
    </div>
  );
}

function LessonHeader({ lesson, totalLessons }) {
  return (
    <header className="lesson-header">
      <p className="lesson-eyebrow">
        Lesson {lesson.index + 1} of {totalLessons}
      </p>
      <h1 className="lesson-title">{lesson.title}</h1>
      <div className="lesson-objective">
        <span className="lesson-objective-label">Learning objective</span>
        <p>{lesson.goal}</p>
      </div>
    </header>
  );
}

export default function LessonView({
  lesson,
  totalLessons,
  canEdit,
  isRetrying,
  isSavingCompletion,
  onRetry,
  onToggleComplete,
  onQuizSubmit,
  onPrevious,
  onNext,
  onFinish,
}) {
  if (lesson.status === "pending") {
    return (
      <article className="lesson">
        <LessonHeader lesson={lesson} totalLessons={totalLessons} />
        <LoadingState
          title="Writing this lesson…"
          message="Lessons are written one at a time, in order. This page updates by itself."
          skeleton
        />
      </article>
    );
  }

  if (lesson.status === "failed") {
    return (
      <article className="lesson">
        <LessonHeader lesson={lesson} totalLessons={totalLessons} />
        <div className="lesson-failed">
          <h2>This lesson couldn't be generated</h2>
          <p>
            The AI service had a problem while writing it. Your other lessons and progress are safe. Only this
            lesson will be regenerated.
          </p>
          {canEdit ? (
            <button type="button" className="btn btn-primary" onClick={onRetry} disabled={isRetrying}>
              {isRetrying ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Retrying…
                </>
              ) : (
                "Retry this lesson"
              )}
            </button>
          ) : (
            <p className="muted">Only the browser that created this course can retry lessons.</p>
          )}
        </div>
      </article>
    );
  }

  const isLast = lesson.index === totalLessons - 1;

  return (
    <article className="lesson">
      <LessonHeader lesson={lesson} totalLessons={totalLessons} />

      <Markdown>{lesson.content}</Markdown>

      <section className="lesson-panel example-panel" aria-labelledby={`example-${lesson.index}`}>
        <h2 id={`example-${lesson.index}`} className="panel-title">
          <span aria-hidden="true">💡</span> Practical example
        </h2>
        <Markdown>{lesson.example}</Markdown>
      </section>

      {lesson.codeExample && (
        <section className="lesson-section" aria-labelledby={`code-${lesson.index}`}>
          <h2 id={`code-${lesson.index}`} className="panel-title">
            <span className="panel-icon-code" aria-hidden="true">&lt;/&gt;</span> Code example
          </h2>
          <Markdown>{lesson.codeExample}</Markdown>
        </section>
      )}

      <section className="lesson-panel takeaways-panel" aria-labelledby={`takeaways-${lesson.index}`}>
        <h2 id={`takeaways-${lesson.index}`} className="panel-title">
          <span aria-hidden="true">📌</span> Key takeaways
        </h2>
        <ul className="takeaways">
          {lesson.keyTakeaways.map((takeaway, i) => (
            <li key={i}>{takeaway}</li>
          ))}
        </ul>
      </section>

      {lesson.quiz.length > 0 && (
        <Quiz key={lesson.index} lesson={lesson} canEdit={canEdit} onSubmit={onQuizSubmit} />
      )}

      <footer className="lesson-footer">
        {canEdit && (
          <button
            type="button"
            className={`btn ${lesson.isCompleted ? "btn-complete" : "btn-secondary"}`}
            onClick={() => onToggleComplete(!lesson.isCompleted)}
            disabled={isSavingCompletion}
            aria-pressed={lesson.isCompleted}
            title={lesson.isCompleted ? "Click to mark as not completed" : undefined}
          >
            {lesson.isCompleted ? "✓ Lesson completed" : "Mark lesson as complete"}
          </button>
        )}
        <div className="lesson-nav">
          {lesson.index > 0 && (
            <button type="button" className="btn btn-ghost" onClick={onPrevious}>
              ← Previous
            </button>
          )}
          {isLast ? (
            <button type="button" className="btn btn-primary" onClick={onFinish}>
              Finish course →
            </button>
          ) : (
            <button type="button" className="btn btn-primary" onClick={onNext}>
              Next lesson →
            </button>
          )}
        </div>
      </footer>
    </article>
  );
}
