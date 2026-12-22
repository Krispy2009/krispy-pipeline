// Prints how many claims `active.json` holds, for update.sh (#129). A missing file is 0. A file that can't be read or
// isn't the expected shape exits nonzero, so nothing is restarted on a guess. Every entry counts, known or not.
import { readFileSync } from "node:fs";
import process from "node:process";

const fail = (why) => {
  console.error(`${why}: ${process.argv[2]}`);
  process.exit(1);
};

let text;
try {
  text = readFileSync(process.argv[2], "utf8");
} catch (error) {
  if (error.code !== "ENOENT") fail("can't read the active claims");
}

if (text === undefined) {
  console.log(0);
} else {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail("the active claims are not valid JSON");
  }
  if (data?.version !== 1 || !Array.isArray(data.claims)) fail("the active claims don't have the expected shape");
  console.log(data.claims.length);
}
