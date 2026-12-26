import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, color: "#f5f0e6", fontFamily: "sans-serif", lineHeight: 1.7 }}>
          <h1 style={{ fontSize: 20 }}>起動に失敗しました</h1>
          <p>ページを再読み込みしてください。直らない場合は、別のブラウザで開いてみてください。</p>
          <p style={{ opacity: 0.7, fontSize: 13 }}>エラー: {this.state.error}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ minHeight: 48, padding: "0 20px", borderRadius: 12, border: 0, background: "#f2c14e", fontWeight: 900 }}
          >
            再読み込み
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const queryClient = new QueryClient();
const rootEl = document.querySelector<HTMLElement>("[data-app-root]");
if (!rootEl) throw new Error("missing app root element");

createRoot(rootEl).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <App />
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
