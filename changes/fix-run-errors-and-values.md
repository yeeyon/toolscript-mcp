- A program that awaits a promise after it rejected gets the error at its `await`, and no longer loses the whole run. A
  rejection that it never handles is a console line.
- `console.log` shows the name and message of an `Error`, `undefined`, and the entries of a `Map` and a `Set`.
- The line numbers of a program error are those of the program, a syntax error shows no frame of the runner, and a
  thrown object shows its content.
- A tool result that is a bare number which does not print back the same, such as `1.10`, `1e3` or `12e4567`, is now
  text. `42` is still a number.
- `hints approve --replace` takes the nested bullets of a hint with it, and they have no number of their own.
