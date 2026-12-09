// The one query language: typed text is the query, everywhere.
//
//   const { node } = parseQuery('from:ana has:attachment -in:trash');
//   compile(node)                                   // a section's QueryCompiler
//   <QueryInput label={t('mail.search')} value={text} onValue={setText} fields={MAIL_FIELDS} suggest={people} />
export { IMPLIED_CMP, parseQuery, tokenize } from './parse';
export type { MarkToken, ParseOptions, ParseResult, ProblemKind, TermToken, Token } from './parse';
export { addTerm, printQuery, printTerm, quoteValue, removeToken } from './print';
export { fieldsOf, mapTerms, termsOf, unsupportedFields } from './tree';
export { ageStart, parseAge, parseQueryDate, parseSize } from './values';
export type { Age } from './values';
export { COMMON_FIELD_DEFS, commonFields, fieldNamed } from './fields';
export type { Choice, FieldDef, ValueKind } from './fields';
export { applySuggestion, caretContext, localValues, suggestionsAt, valueSuggestions } from './suggest';
export type { CaretContext, Suggestion, ValueSuggester, ValueSuggestion } from './suggest';
export { QueryInput } from './input';
export type { QueryInputProps } from './input';
