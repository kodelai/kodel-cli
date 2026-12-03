/**
 * What a model id may look like in a record, a config key or a node's `model`: the state is not redacted, so nothing
 * free-form. Kept apart from the usage records so that the code that decides (the registry) never imports a usage module.
 */
export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;

/**
 * The model of a manager session (`manager.engines.<engine>.model` of the node's registry). It goes into an argv and
 * into a stored record, so it is stricter than the `model` key of an `engines` profile, and it allows what a
 * provider-qualified id needs (`anthropic/claude-sonnet-5-5`, `model@tag`, `model+variant`).
 */
export const MANAGER_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
