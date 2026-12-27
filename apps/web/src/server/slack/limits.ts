import "server-only";
import type { Block, Button, Form, Message, Plain } from "./types";

/**
 * What Slack refuses, from its reference of blocks and forms. The stand-in holds everything to it
 * that the product sends, and so do the tests: nothing else would show a message that is too long
 * before a real Slack does.
 */
const MOST_BLOCKS = 50;
const MOST_BLOCKS_IN_FORM = 100;

export function brokenLimits(sent: Message | Form): string[] {
  const broken: string[] = [];
  const most = (what: string, text: string | undefined, max: number, least = 1) => {
    if (text === undefined) return;
    if (text.length < least || text.length > max) broken.push(`${what} has ${text.length} characters, and may have ${least} to ${max}`);
  };
  const plain = (what: string, text: Plain | undefined, max: number) => {
    if (text && (text.type !== "plain_text" || text.emoji !== false)) broken.push(`${what} is no plain text`);
    most(what, text?.text, max);
  };
  const button = (one: Button) => {
    most("a button's action_id", one.action_id, 255);
    plain("a button", one.text, 75);
    most("a button's value", one.value, 2_000);
    most("a button's url", one.url, 3_000);
    if (one.confirm) {
      plain("a confirmation's title", one.confirm.title, 100);
      plain("a confirmation", one.confirm.text, 300);
      plain("a confirmation's yes", one.confirm.confirm, 30);
      plain("a confirmation's no", one.confirm.deny, 30);
    }
  };
  const block = (one: Block) => {
    most("a block_id", one.block_id, 255);
    if (one.type === "section") {
      if (one.text.type === "plain_text") plain("a section", one.text, 3_000);
      else most("a section", one.text.text, 3_000);
    } else if (one.type === "actions") {
      if (one.elements.length < 1 || one.elements.length > 25) broken.push(`an actions block has ${one.elements.length} elements`);
      one.elements.forEach(button);
      if (new Set(one.elements.map(({ action_id }) => action_id)).size < one.elements.length) broken.push("two buttons have one action_id");
    } else {
      plain("a label", one.label, 2_000);
      const { element } = one;
      most("a menu's action_id", element.action_id, 255);
      plain("a placeholder", element.placeholder, 150);
      if (element.options.length < 1 || element.options.length > 100) broken.push(`a menu has ${element.options.length} options`);
      for (const option of element.options) {
        plain("an option", option.text, 75);
        most("an option's value", option.value, 150);
      }
      if (new Set(element.options.map(({ value }) => value)).size < element.options.length) broken.push("two options have one value");
      const first = element.initial_option;
      if (first && !element.options.some(({ text, value }) => text.text === first.text.text && value === first.value)) broken.push("the option that is chosen is none of the options");
    }
  };

  const isForm = "callback_id" in sent;
  const blocks = sent.blocks ?? [];
  blocks.forEach(block);
  if (new Set(blocks.map(({ block_id }) => block_id)).size < blocks.length) broken.push("two blocks have one block_id");
  if (blocks.length > (isForm ? MOST_BLOCKS_IN_FORM : MOST_BLOCKS)) broken.push(`there are ${blocks.length} blocks`);
  if (isForm) {
    plain("a form's title", sent.title, 24);
    plain("a form's button", sent.submit, 24);
    plain("a form's way out", sent.close, 24);
    most("a form's callback_id", sent.callback_id, 255);
    most("a form's private_metadata", sent.private_metadata, 3_000, 0);
    if (blocks.length === 0) broken.push("a form has no block");
    if (!sent.submit && blocks.some(({ type }) => type === "input")) broken.push("a form asks for something and has no button to send it");
  } else {
    if (blocks.some(({ type }) => type === "input")) broken.push("a message asks for something, and only a form may");
    // More is allowed, but Slack may cut it into several messages, and refuses it when a message is written anew.
    most("a message's text", sent.text, 4_000);
  }
  return broken;
}
