import { test } from '@testsy-ai/testsy';

/**
 * Exported by `testsy explore` from a passed run of:
 * Add the todos Buy milk and Walk the dog. Mark Buy milk as completed. Check the Active filter shows only Walk the dog and the counter says 1 item left.
 * Tidied by hand after export (the run's checks put in the order of the steps, a repeated click removed), as
 * `testsy guide explore` suggests.
 */
test('active filter shows only open todos', async ({ page, agent, expect }) => {
  await page.goto('/todomvc');

  await agent.act('Add two todos with the names Buy milk and Walk the dog.', async () => {
    await page
      .getByRole('textbox', { name: 'What needs to be done?', exact: true })
      .fill('Buy milk');
    await page.getByRole('textbox', { name: 'What needs to be done?', exact: true }).press('Enter');
    await page
      .getByRole('textbox', { name: 'What needs to be done?', exact: true })
      .fill('Walk the dog');
    await page.getByRole('textbox', { name: 'What needs to be done?', exact: true }).press('Enter');
  });
  await expect(page.getByTestId('todo-item').filter({ hasText: 'Buy milk' })).toContainText(
    'Buy milk',
  );
  await expect(page.getByTestId('todo-item').filter({ hasText: 'Walk the dog' })).toContainText(
    'Walk the dog',
  );
  await agent.assert('Confirm both requested todos exist: Buy milk and Walk the dog.');

  await agent.act(
    'Mark the existing Buy milk todo as completed; do not change Walk the dog.',
    async () => {
      await page
        .getByTestId('todo-item')
        .filter({ hasText: 'Buy milk' })
        .click({ position: { x: 23, y: 30 } });
    },
  );
  await expect(page.getByTestId('todo-count').filter({ hasText: 'item left' })).toContainText(
    '1 item left',
  );
  await agent.assert('Confirm Buy milk is completed.');

  await agent.act('Show the Active filter.', async () => {
    await page.getByRole('link', { name: 'Active' }).click();
  });
  await expect(page.getByTestId('todo-item').filter({ hasText: 'Walk the dog' })).toContainText(
    'Walk the dog',
  );
  await expect(page.getByTestId('todo-count').filter({ hasText: 'item left' })).toContainText(
    '1 item left',
  );
  await agent.assert(
    'Confirm the Active filter shows only the existing Walk the dog todo, and the counter says 1 item left.',
  );
});
