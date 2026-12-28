const VARIABLE_RE = /\{\{\s*(\w+)\s*\}\}/g;

export interface PersonaVariables {
  name: string;
  aliases: readonly string[];
  /** The owner as the chat shows them. */
  ownerNames: readonly string[];
}

/**
 * Puts the values of {{name}}, {{aliases}} and {{owner}} into what the owner wrote about a
 * character. Any other word in double braces stays as it is.
 */
export function fillPersonaVariables(text: string, variables: PersonaVariables): string {
  const values = new Map([
    ['name', variables.name],
    // In brackets, or she takes the words for a name.
    ['aliases', variables.aliases.join('、') || '（没有别名）'],
    ['owner', variables.ownerNames.join('、') || '（名字未知）'],
  ]);
  return text.replace(
    VARIABLE_RE,
    (whole, word: string) => values.get(word.toLowerCase()) ?? whole,
  );
}
