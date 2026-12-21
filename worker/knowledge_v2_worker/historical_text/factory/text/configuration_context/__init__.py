"""Source inventory for Configuration Context diagnostics."""


NAMESPACE_PREFIX = "configuration:"


def is_configuration_namespace(namespace: str) -> bool:
    return namespace.startswith(NAMESPACE_PREFIX)
