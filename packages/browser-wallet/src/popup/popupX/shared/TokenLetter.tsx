import React from 'react';

/** The first letter of a token instead of its picture, which would come from a server that its maker chose. */
export default function TokenLetter({ symbol }: { symbol: string }) {
    return (
        <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="10" stroke="#6fa8ff" strokeWidth="1.6" />
            <text x="12" y="16" textAnchor="middle" fontSize="11" fontWeight="600" fill="#6fa8ff">
                {([...symbol].find((c) => /[\p{L}\p{N}]/u.test(c)) ?? '?').toUpperCase()}
            </text>
        </svg>
    );
}
