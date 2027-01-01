//! Where the animation alone would put a point, and the way back to the resting pose.
use crate::math::*;

#[derive(Clone, Copy)]
pub struct Skin { pub bones: [u16; 4], pub shares: [f32; 4] }

impl Skin {
    #[inline(always)]
    pub fn frame(&self, bones: &[Frame]) -> Frame {
        let mut sum = Frame::zero();
        for lane in 0..4 {
            let share = self.shares[lane];
            if share > 0.0 { sum.add(&bones[self.bones[lane] as usize], share); }
        }
        sum
    }
}
