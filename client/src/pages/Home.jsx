import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { createCourse } from "../services/api.js";
import { addCourse } from "../services/library.js";

// Same limits as the backend (server/models/Course.js). The server still
// validates everything - these checks just give instant feedback.
const TOPIC_MIN = 3;
const TOPIC_MAX = 120;

const SUGGESTIONS = [
  { topic: "How does AI work?", domain: "Technology", tone: "tech" },
  { topic: "Psychology of Human Behaviour", domain: "Psychology", tone: "mind" },
  { topic: "Fundamentals of Investing", domain: "Finance", tone: "money" },
  { topic: "Operating Systems", domain: "Computer Science", tone: "tech" },
  { topic: "Quantum Computing", domain: "Science", tone: "science" },
  { topic: "History of the Indian Constitution", domain: "History", tone: "history" },
];

const STEPS = [
  { title: "Choose a topic", text: "Type anything you're curious about, from React hooks to Roman history." },
  { title: "Explore bite-sized lessons", text: "3–4 short lessons that build from fundamentals, with real-world examples." },
  { title: "Test your understanding", text: "Quick quizzes after each lesson, with explanations for every answer." },
];

function validateTopic(raw) {
  const topic = raw.replace(/\s+/g, " ").trim();
  if (!topic) return { error: "Please enter a topic." };
  if (topic.length < TOPIC_MIN) return { error: `Topic must be at least ${TOPIC_MIN} characters.` };
  if (topic.length > TOPIC_MAX) return { error: `Topic must be at most ${TOPIC_MAX} characters.` };
  if (!/\p{L}/u.test(topic)) return { error: "Topic must contain letters." };
  return { topic };
}

export default function Home() {
  const navigate = useNavigate();
  const [input, setInput] = useState("");
  const [fieldError, setFieldError] = useState("");
  const [requestError, setRequestError] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function generate(rawTopic) {
    if (isSubmitting) return; // ignore double clicks / Enter spam
    const { topic, error } = validateTopic(rawTopic);
    if (error) {
      setFieldError(error);
      return;
    }

    setFieldError("");
    setRequestError("");
    setIsSubmitting(true);
    try {
      const { id, editToken } = await createCourse(topic);
      addCourse(id, editToken); // remember it in this browser's library
      // The API returns as soon as the course exists - generation continues in
      // the background and the course page shows its progress.
      navigate(`/course/${id}`);
    } catch (err) {
      setRequestError(err.message);
      setIsSubmitting(false);
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    generate(input);
  }

  function handleSuggestion(topic) {
    setInput(topic);
    generate(topic);
  }

  const length = input.trim().length;

  return (
    <>
      <section className="hero">
        <div className="container">
          <span className="hero-eyebrow">
            <span className="hero-eyebrow-dot" aria-hidden="true" />
            Free and open: no sign-up needed
          </span>
          <h1 className="hero-title">
            Understand Anything.{" "}
            <span className="hero-title-accent">
              One <span className="nowrap">Mini-Course</span> at a Time.
            </span>
          </h1>
          <p className="hero-subtitle">
            Turn any topic into an interactive learning experience. Explore bite-sized lessons, understand
            concepts through practical examples and test your knowledge with engaging quizzes.
          </p>

          <form className="topic-form" onSubmit={handleSubmit} noValidate>
            <label htmlFor="topic" className="topic-label">
              What do you want to learn today?
            </label>
            <div className={`topic-input-row${fieldError ? " has-error" : ""}`}>
              <input
                id="topic"
                className="topic-input"
                type="text"
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  if (fieldError) setFieldError("");
                }}
                placeholder="e.g. How does blockchain work? Machine Learning, Human Psychology, Operating Systems..."
                maxLength={TOPIC_MAX + 20}
                disabled={isSubmitting}
                autoComplete="off"
                aria-invalid={Boolean(fieldError)}
                aria-describedby="topic-help"
              />
              <button type="submit" className="btn btn-primary btn-lg" disabled={isSubmitting}>
                {isSubmitting ? (
                  <>
                    <span className="spinner" aria-hidden="true" />
                    Creating your course…
                  </>
                ) : (
                  "Generate My Mini-Course →"
                )}
              </button>
            </div>
            <div className="topic-meta" id="topic-help" aria-live="polite">
              {fieldError ? (
                <span className="field-error">{fieldError}</span>
              ) : (
                <span>Technical or not: code, science, history, money, the mind…</span>
              )}
              <span style={{ color: length > TOPIC_MAX ? "var(--c-danger)" : undefined }}>
                {length}/{TOPIC_MAX}
              </span>
            </div>
            {requestError && (
              <div className="alert alert-error" role="alert">
                {requestError}
              </div>
            )}
          </form>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <div className="section-header">
            <h2 className="section-title">Need inspiration?</h2>
            <p className="section-subtitle">Pick a topic and start learning in one click.</p>
          </div>
          <div className="suggestion-grid">
            {SUGGESTIONS.map(({ topic, domain, tone }) => (
              <button
                key={topic}
                type="button"
                className="suggestion-card"
                onClick={() => handleSuggestion(topic)}
                disabled={isSubmitting}
              >
                <span className={`suggestion-domain domain-${tone}`}>{domain}</span>
                <span className="suggestion-topic">{topic}</span>
                <span className="suggestion-cta">Start learning →</span>
              </button>
            ))}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="container">
          <div className="section-header">
            <h2 className="section-title">How it works</h2>
          </div>
          <ol className="steps" style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {STEPS.map((step, i) => (
              <li key={step.title} className="step">
                <span className="step-number">{i + 1}</span>
                <h3 className="step-title">{step.title}</h3>
                <p className="step-text">{step.text}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>
    </>
  );
}
