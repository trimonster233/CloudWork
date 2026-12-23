import { realpath } from 'fs/promises'
import { resolve, sep } from 'path';

export interface PathValidationResult {
    valid: boolean;
    error?: string;
}

/**
 * Validates that a path is within the allowed working directory
 * @param targetPath - The path to validate (can be relative or absolute)
 * @param workingDirectory - The session's working directory (must be absolute)
 * @returns Validation result
 */
export function validatePath(targetPath: string, workingDirectory: string): PathValidationResult {
    // Resolve both paths to absolute paths to handle path traversal attempts
    const resolvedTarget = resolve(workingDirectory, targetPath);
    const resolvedWorkingDir = resolve(workingDirectory);

    // Check if the resolved target path starts with the working directory
    // This prevents access to files outside the working directory
    const normalizedTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget
    const normalizedWorkingDir = process.platform === 'win32' ? resolvedWorkingDir.toLowerCase() : resolvedWorkingDir
    const workingDirPrefix = normalizedWorkingDir.endsWith(sep) ? normalizedWorkingDir : normalizedWorkingDir + sep

    if (normalizedTarget !== normalizedWorkingDir && !normalizedTarget.startsWith(workingDirPrefix)) {
        return {
            valid: false,
            error: `Access denied: Path '${targetPath}' is outside the working directory`
        };
    }

    return { valid: true };
}

/**
 * Validates that a target path stays within the working directory OR any
 * explicitly allowlisted extra read-only root directory (e.g. the active
 * Antigravity session's artifact brain directory).
 */
export function validatePathWithinAnyRoot(
    targetPath: string,
    workingDirectory: string,
    extraRoots: readonly string[] = []
): PathValidationResult {
    const primary = validatePath(targetPath, workingDirectory)
    if (primary.valid) {
        return primary
    }

    const resolvedTarget = resolve(workingDirectory, targetPath)
    for (const root of extraRoots) {
        if (!root) continue
        if (validatePath(resolvedTarget, root).valid) {
            return { valid: true }
        }
    }

    return primary
}

/** Resolve a path and verify that its canonical target remains in the workspace. */
export async function resolveRealPathWithinWorkingDirectory(
    targetPath: string,
    workingDirectory: string,
    resolvedWorkingDirectory?: string
): Promise<string | null> {
    if (!validatePath(targetPath, workingDirectory).valid) {
        return null
    }

    try {
        const [resolvedTarget, canonicalWorkingDirectory] = await Promise.all([
            realpath(resolve(workingDirectory, targetPath)),
            resolvedWorkingDirectory ?? realpath(workingDirectory)
        ])
        return validatePath(resolvedTarget, canonicalWorkingDirectory).valid
            ? resolvedTarget
            : null
    } catch {
        return null
    }
}

/**
 * Resolve a path and verify that its canonical target (after following symlinks)
 * remains within the working directory or one of the extra read-only roots.
 */
export async function resolveRealPathWithinAnyRoot(
    targetPath: string,
    workingDirectory: string,
    extraRoots: readonly string[] = []
): Promise<string | null> {
    const validation = validatePathWithinAnyRoot(targetPath, workingDirectory, extraRoots)
    if (!validation.valid) {
        return null
    }

    const resolvedCandidate = resolve(workingDirectory, targetPath)
    let realTarget: string
    try {
        realTarget = await realpath(resolvedCandidate)
    } catch {
        return null
    }

    const roots = [workingDirectory, ...extraRoots].filter(Boolean)
    for (const root of roots) {
        try {
            const canonicalRoot = await realpath(root)
            if (validatePath(realTarget, canonicalRoot).valid) {
                return realTarget
            }
        } catch {
            continue
        }
    }
    return null
}
