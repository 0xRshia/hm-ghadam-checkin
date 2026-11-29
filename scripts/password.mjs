import { emitKeypressEvents } from "node:readline";
import { hashPassword, validPassword } from "../server/security.ts";

async function readPassword() {
  const input = process.stdin;
  input.setEncoding("utf8");
  if (!input.isTTY) {
    let value = "";
    for await (const part of input) {
      value += part;
      if (value.length > 258) return "";
    }
    return value.replace(/\r?\n$/, "");
  }

  process.stderr.write("Admin password (12–128 characters, input hidden): ");
  emitKeypressEvents(input);
  input.setRawMode(true);
  try {
    return await new Promise(resolve => {
      let value = "";
      function onKey(text, key) {
        if (key?.ctrl && key.name === "c") {
          input.off("keypress", onKey);
          process.exitCode = 130;
          resolve(null);
        } else if (key?.name === "return" || key?.name === "enter") {
          input.off("keypress", onKey);
          resolve(value);
        } else if (key?.name === "backspace") {
          value = Array.from(value).slice(0, -1).join("");
        } else if (text && !key?.ctrl && !key?.meta) {
          value += text;
        }
      }
      input.on("keypress", onKey);
      input.resume();
    });
  } finally {
    input.setRawMode(false);
    input.pause();
    process.stderr.write("\n");
  }
}

const password = await readPassword();
if (password !== null) {
  if (validPassword(password)) console.log(await hashPassword(password));
  else {
    console.error("Enter a single-line password of 12–128 characters.");
    process.exitCode = 1;
  }
}
