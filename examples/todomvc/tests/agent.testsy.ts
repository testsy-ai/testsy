import { test } from '@testsy-ai/testsy';

test('agent adds a named todo', async ({ page, agent, expect, unique }) => {
  const name = unique('todo');
  await page.goto('/todomvc');
  await agent.act('add a todo called {name}', { params: { name } });
  await expect(page.getByTestId('todo-title')).toHaveText(name);
  await agent.assert('the list shows exactly one todo and the counter says 1 item left');
});
