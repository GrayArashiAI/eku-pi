import { Component, type ReactNode } from 'react';
import { Button } from './ui/button.js';
import { EmptyState } from './ui/status.js';

interface Props {
  children: ReactNode;
  /** The page is tried again when this changes, so opening something else leaves the error. */
  resetKey?: string | undefined;
}

/** Shows a page that failed to render as an error instead of leaving the whole window blank. */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidUpdate(previous: Props) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  override render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <EmptyState
        title="这个页面显示不出来"
        description={`刷新后还是这样的话，请把这条错误发给开发者：${error.message}`}
        action={<Button onClick={() => window.location.reload()}>刷新</Button>}
      />
    );
  }
}
