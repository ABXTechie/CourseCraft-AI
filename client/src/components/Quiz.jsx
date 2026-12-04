import { useState } from "react";

// Interactive multiple-choice quiz for one lesson.
//
// Before submission the API doesn't send correct answers at all, so nothing
// can be checked in the browser: answers go to the server, which scores them
// and returns the correct answers + explanations. After submission (now or on
// a later visit) the quiz shows in review mode from the saved result.
//
// The parent renders <Quiz key={lessonIndex}> so selections reset per lesson.
export default function Quiz({ lesson, canEdit, onSubmit }) {
  const total = lesson.quiz.length;
  const submitted = lesson.quizSubmitted;
  const [selected, setSelected] = useState(() => Array(total).fill(null));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState("");

  const answers = submitted ? lesson.quizAnswers : selected;
  const answeredCount = selected.filter((s) => s !== null).length;
  const locked = submitted || !canEdit || isSubmitting;

  function choose(questionIndex, optionIndex) {
    if (locked) return;
    setSelected((prev) => prev.map((value, i) => (i === questionIndex ? optionIndex : value)));
    if (error) setError("");
  }

  async function handleSubmit(event) {
    event.preventDefault();
    if (isSubmitting || submitted) return; // guards against double submits
    if (answeredCount < total) {
      setError("Answer every question before submitting.");
      return;
    }
    setIsSubmitting(true);
    setError("");
    try {
      await onSubmit(selected);
    } catch (err) {
      setError(err.message);
    } finally {
      setIsSubmitting(false);
    }
  }

  const score = lesson.quizScore ?? 0;
  const feedback =
    score === total ? "Perfect score: you've got this lesson down." :
    score >= total / 2 ? "Good work. Review the explanations below to fill the gaps." :
    "Worth another read: the explanations below show where it went wrong.";

  return (
    <section className="quiz" aria-labelledby={`quiz-title-${lesson.index}`}>
      <div className="quiz-header">
        <div>
          <h2 id={`quiz-title-${lesson.index}`} className="quiz-title">
            Check your understanding
          </h2>
          <p className="quiz-subtitle">
            {submitted ? "Your answers have been saved." : `${total} quick questions on this lesson.`}
          </p>
        </div>
        {submitted && (
          <div className={`quiz-score ${score === total ? "perfect" : ""}`} aria-label={`Score ${score} out of ${total}`}>
            <span className="quiz-score-value">
              {score}/{total}
            </span>
            <span className="quiz-score-label">correct</span>
          </div>
        )}
      </div>

      {submitted && <p className="quiz-feedback">{feedback}</p>}
      {!canEdit && !submitted && (
        <div className="alert alert-info">
          Quizzes can only be taken in the browser that created this course.
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate>
        {lesson.quiz.map((q, qi) => {
          const isRight = submitted && answers[qi] === q.answer;
          return (
            <fieldset key={qi} className="quiz-question" disabled={locked}>
              <legend className="quiz-question-text">
                <span className="quiz-question-number">Question {qi + 1}</span>
                {q.question}
              </legend>

              <div className="quiz-options">
                {q.options.map((option, oi) => {
                  const isSelected = answers[qi] === oi;
                  let state = "";
                  if (submitted && oi === q.answer) state = "correct";
                  else if (submitted && isSelected) state = "incorrect";
                  return (
                    <label
                      key={oi}
                      className={`quiz-option${isSelected ? " selected" : ""}${state ? ` ${state}` : ""}`}
                    >
                      <input
                        type="radio"
                        className="visually-hidden"
                        name={`lesson-${lesson.index}-q-${qi}`}
                        checked={isSelected}
                        onChange={() => choose(qi, oi)}
                      />
                      <span className="quiz-option-marker" aria-hidden="true">
                        {String.fromCharCode(65 + oi)}
                      </span>
                      <span className="quiz-option-text">{option}</span>
                      {state === "correct" && <span className="quiz-option-tag">Correct answer</span>}
                      {state === "incorrect" && <span className="quiz-option-tag">Your answer</span>}
                    </label>
                  );
                })}
              </div>

              {submitted && (
                <div className={`quiz-explanation ${isRight ? "right" : "wrong"}`}>
                  <strong>{isRight ? "Correct." : "Not quite."}</strong> {q.explanation}
                </div>
              )}
            </fieldset>
          );
        })}

        {!submitted && canEdit && (
          <div className="quiz-actions">
            <span className="quiz-progress">
              {answeredCount}/{total} answered
            </span>
            <button type="submit" className="btn btn-primary" disabled={isSubmitting || answeredCount < total}>
              {isSubmitting ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Checking…
                </>
              ) : (
                "Submit answers"
              )}
            </button>
          </div>
        )}

        {error && (
          <div className="alert alert-error quiz-error" role="alert">
            {error}
          </div>
        )}
      </form>
    </section>
  );
}
