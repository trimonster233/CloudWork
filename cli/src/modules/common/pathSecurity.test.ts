import { describe, it, expect } from 'vitest';
import { validatePath, validatePathWithinAnyRoot } from './pathSecurity';

describe('validatePath', () => {
    const workingDir = '/home/user/project';

    it('should allow paths within working directory', () => {
        expect(validatePath('/home/user/project/file.txt', workingDir).valid).toBe(true);
        expect(validatePath('file.txt', workingDir).valid).toBe(true);
        expect(validatePath('./src/file.txt', workingDir).valid).toBe(true);
    });

    it('should reject paths outside working directory', () => {
        const result = validatePath('/etc/passwd', workingDir);
        expect(result.valid).toBe(false);
        expect(result.error).toContain('outside the working directory');
    });

    it('should prevent path traversal attacks', () => {
        const result = validatePath('../../.ssh/id_rsa', workingDir);
        expect(result.valid).toBe(false);
        expect(result.error).toContain('outside the working directory');
    });

    it('should correctly handle working directory at filesystem root', () => {
        const rootDir = '/'
        expect(validatePath('/etc/passwd', rootDir).valid).toBe(true);
        expect(validatePath('etc/passwd', rootDir).valid).toBe(true);
    });

    it('should not treat sibling directories as inside working directory', () => {
        const result = validatePath('/home/user/project2/file.txt', workingDir);
        expect(result.valid).toBe(false);
        expect(result.error).toContain('outside the working directory');
    });

    it('should allow the working directory itself', () => {
        expect(validatePath('.', workingDir).valid).toBe(true);
        expect(validatePath(workingDir, workingDir).valid).toBe(true);
    });
});

describe('validatePathWithinAnyRoot', () => {
    const workingDir = '/home/user/project';
    const brainRoot = '/home/user/.gemini/antigravity-cli/brain/session-1234';

    it('allows files inside extra read-only roots while blocking siblings and escapes', () => {
        expect(validatePathWithinAnyRoot(`${brainRoot}/walkthrough.md`, workingDir, [brainRoot]).valid).toBe(true);
        expect(validatePathWithinAnyRoot('/home/user/.gemini/antigravity-cli/brain/other-session/walkthrough.md', workingDir, [brainRoot]).valid).toBe(false);
        expect(validatePathWithinAnyRoot(`${brainRoot}/../other-session/walkthrough.md`, workingDir, [brainRoot]).valid).toBe(false);
        expect(validatePathWithinAnyRoot('/etc/passwd', workingDir, [brainRoot]).valid).toBe(false);
    });
});
