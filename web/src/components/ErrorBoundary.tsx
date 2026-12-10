import React from 'react';

interface ErrorBoundaryProps {
  children: React.ReactNode;
  title?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Unexpected rendering error'
    };
  }

  componentDidCatch(error: Error): void {
    // Kept concise for production diagnostics without exposing sensitive state
    console.error('Barakah ErrorBoundary caught:', error?.message || error);
  }

  handleRetry = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            margin: '32px auto',
            maxWidth: 460,
            padding: 20,
            borderRadius: 12,
            border: '1px solid #FCA5A5',
            background: '#FEF2F2',
            color: '#7F1D1D',
            fontFamily: 'system-ui, sans-serif'
          }}
        >
          <h3 style={{ margin: '0 0 8px', fontSize: 16 }}>
            {this.props.title || 'Workspace Recovery'}
          </h3>
          <p style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.45 }}>
            Something interrupted this screen. Your saved data is safe. ({this.state.errorMessage})
          </p>
          <div style={{ display: 'flex', gap: 10 }}>
            <button
              type="button"
              onClick={this.handleRetry}
              style={{
                padding: '7px 14px',
                borderRadius: 8,
                border: '1px solid #1F4E63',
                background: '#1F4E63',
                color: '#FFFFFF',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              Retry Section
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '7px 14px',
                borderRadius: 8,
                border: '1px solid #CBD5E1',
                background: '#FFFFFF',
                color: '#0F172A',
                fontWeight: 600,
                cursor: 'pointer'
              }}
            >
              Reload App
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
