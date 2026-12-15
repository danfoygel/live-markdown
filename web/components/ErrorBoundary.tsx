// Keeps an error in one view from blanking the page. React unmounts the whole
// app when a render or an effect throws and nothing catches it, which is how
// one bad comment range in the diff view left an empty window (2026-11-23).
// With this around a view, the rest of the app stays up, including the editor
// that holds the document and saves it.

import { Component, type ReactNode } from "react";

type Props = {
  /** What stopped, as the message names it ("The diff view") */
  what: string;
  /**
   * The view is tried again when any of these changes (another file, another
   * view, new text to show), so an error doesn't outlast the input behind it.
   */
  resetKeys: readonly unknown[];
  children: ReactNode;
};

type State = { error: Error | null; resetKeys: readonly unknown[] };

const same = (a: readonly unknown[], b: readonly unknown[]) =>
  a.length === b.length && a.every((x, i) => Object.is(x, b[i]));

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, resetKeys: this.props.resetKeys };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
    return same(props.resetKeys, state.resetKeys)
      ? null
      : { error: null, resetKeys: props.resetKeys };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="diff-wrap">
        <div className="empty view-error">
          <p>{this.props.what} hit an error and stopped. Your file is unaffected.</p>
          <p className="view-error-detail">{error.message}</p>
          <button className="btn" onClick={() => this.setState({ error: null })}>
            Show it again
          </button>
        </div>
      </div>
    );
  }
}
