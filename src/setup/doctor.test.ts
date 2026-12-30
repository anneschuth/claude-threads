import { expect, it } from 'bun:test';
import { sendsTokenUnencrypted } from './doctor.js';

it.each([
  ['http://chat.example.com', true],
  ['https://chat.example.com', false],
  ['http://localhost:8065', false],
  ['http://127.0.0.1:8065', false],
  ['http://[::1]:8065', false],
  ['http://localhost.example.com', true],
  ['not an address', false],
])('%s sends the token unencrypted: %p', (address, expected) => {
  expect(sendsTokenUnencrypted(address)).toBe(expected);
});
