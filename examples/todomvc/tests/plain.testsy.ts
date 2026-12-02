import { test } from '@testsy-ai/testsy';

test(
  'clear completed empties the list',
  'Add a todo called Pay rent, mark it completed, click Clear completed, and check the list has no todos left.',
  { url: '/todomvc' },
);
