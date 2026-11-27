/**
 * Importing this module registers the built-in types. Everything that
 * reads the registry imports from here, so no code path can see a registry
 * that is still empty.
 */
export { isOwnerField, relationIds } from "./builtin";
export { FieldValueError, describeFieldTypes, fieldType, registeredFieldTypes } from "./registry";
