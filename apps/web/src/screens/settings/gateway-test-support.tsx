import type { CoreClient } from '@openkit/core-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CoreClientProvider } from '../../app/core-client';
import { AiInterfaceScreen } from './AiInterfaceScreen';

export function renderScreen(
  client: CoreClient,
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
) {
  const rendered = render(<AiInterfaceScreen />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>
        <CoreClientProvider client={client}>
          <MemoryRouter>{children}</MemoryRouter>
        </CoreClientProvider>
      </QueryClientProvider>
    ),
  });
  return {
    ...rendered,
    queryClient,
    remountInSameSession() {
      rendered.rerender(<div>other page</div>);
      rendered.rerender(<AiInterfaceScreen />);
    },
  };
}
