import { useMemo } from 'react';
import { createAvatar } from '@dicebear/core';
import { initials } from '@dicebear/collection';
import type { TUser } from 'librechat-data-provider';

const avatarCache: Record<string, string> = {};

/** The fields an avatar is drawn from; a whole `TUser` qualifies. */
export type AvatarUser = Pick<Partial<TUser>, 'name' | 'username' | 'avatar'>;

const useAvatar = (user: AvatarUser | null | undefined): string => {
  return useMemo(() => {
    const { username, name } = user ?? {};
    const seed = name || username;
    if (!seed) {
      return '';
    }

    if (user?.avatar && user?.avatar !== '') {
      return user.avatar;
    }

    if (avatarCache[seed]) {
      return avatarCache[seed];
    }

    const avatar = createAvatar(initials, {
      seed,
      fontFamily: ['Inter', 'Verdana'],
      fontSize: 36,
      backgroundType: ['solid'],
      /** STELLA : violets de la charte, tous lisibles sous un texte blanc (contraste ≥ 4,5:1). */
      backgroundColor: ['7653c4', '6a4bb8', '5a429c', '6d28d9', '3b0a8f'],
      textColor: ['ffffff'],
    });

    let avatarDataUri = '';
    try {
      avatarDataUri = avatar.toDataUri();
      if (avatarDataUri) {
        avatarCache[seed] = avatarDataUri;
      }
    } catch (error) {
      console.error('Failed to generate avatar:', error);
    }

    return avatarDataUri;
  }, [user]);
};

export default useAvatar;
